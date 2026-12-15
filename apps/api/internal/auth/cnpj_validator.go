package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/rs/zerolog/log"
)

const (
	cnpjCacheTTL    = 24 * time.Hour
	cnpjAPITimeout  = 5 * time.Second
	cnpjCachePrefix = "cnpj:validate:"

	// Cache sentinel values stored in Redis.
	cacheValMEI     = "MEI"
	cacheValNotMEI  = "NOT_MEI"
	cacheValInvalid = "INVALID"
)

// ErrInvalidCNPJ is returned when the CNPJ fails the check-digit algorithm.
var ErrInvalidCNPJ = errors.New("CNPJ inválido")

// ErrNotMEI is returned when the CNPJ belongs to a company that is not a MEI.
var ErrNotMEI = errors.New("CNPJ não pertence a um MEI")

// ErrCNPJNotFound is returned when the CNPJ passes the check-digit algorithm
// but is absent from the Receita's public base (cnpj.ws 404).
//
// This is NOT a malformed CNPJ — it is usually a recently-opened company that
// the public base has not indexed yet, which is exactly our ME/EPP target
// audience (companies getting ready for the Sep/2026 NFS-e obligation).
// Callers MUST NOT block registration on this: the check digits already proved
// the number is structurally valid, and a bogus CNPJ cannot emit anyway — the
// first emission requires an A1 certificate issued to that very CNPJ.
//
// Before 2026-07-16 the 404 was folded into ErrInvalidCNPJ, which blocked those
// companies with the message "dígito verificador incorreto" — factually wrong
// and a silent funnel killer.
var ErrCNPJNotFound = errors.New("CNPJ não encontrado na base pública da Receita")

// CNPJValidator validates CNPJ check digits and confirms the company is a MEI
// via the public Receita Federal API. Results are cached in Redis for 24 h.
type CNPJValidator struct {
	rdb    *redis.Client
	client *http.Client
	apiURL string // base URL, e.g. "https://publica.cnpj.ws"
}

// NewCNPJValidator creates a validator connected to the given Redis URL.
// Prefer NewCNPJValidatorWithClient when a shared *redis.Client already exists.
func NewCNPJValidator(redisURL string) (*CNPJValidator, error) {
	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		return nil, fmt.Errorf("cnpj_validator: parse redis url: %w", err)
	}
	return &CNPJValidator{
		rdb:    redis.NewClient(opt),
		client: &http.Client{Timeout: cnpjAPITimeout},
		apiURL: "https://publica.cnpj.ws",
	}, nil
}

// NewCNPJValidatorWithClient creates a validator using the provided Redis client.
// Use this to share a single connection pool across multiple components.
func NewCNPJValidatorWithClient(rdb *redis.Client) *CNPJValidator {
	return &CNPJValidator{
		rdb:    rdb,
		client: &http.Client{Timeout: cnpjAPITimeout},
		apiURL: "https://publica.cnpj.ws",
	}
}

// Validate checks the CNPJ check digits and then confirms it is a MEI via
// the Receita Federal API. Returns ErrInvalidCNPJ or ErrNotMEI on rejection.
// On API timeout the check is skipped (fail-open) to avoid blocking legitimate
// registrations when the RF service is unavailable.
func (v *CNPJValidator) Validate(ctx context.Context, cnpj string) error {
	if !checkDigits(cnpj) {
		return ErrInvalidCNPJ
	}

	// Check Redis cache.
	cacheKey := cnpjCachePrefix + cnpj
	cached, err := v.rdb.Get(ctx, cacheKey).Result()
	if err == nil {
		return sentinelToError(cached)
	}

	// Call Receita Federal API.
	result, err := v.fetchPorte(ctx, cnpj)
	if err != nil {
		// Fail-open on timeout / RF unavailable — log and allow.
		log.Ctx(ctx).Warn().Err(err).
			Msg("cnpj_validator: RF API unavailable, skipping MEI check")
		return nil
	}

	// Cache and return.
	_ = v.rdb.Set(ctx, cacheKey, result, cnpjCacheTTL).Err()
	return sentinelToError(result)
}

// rfResponse is the subset of the cnpj.ws response we need.
//
// publica.cnpj.ws returns MEI status in simples.mei as the string "Sim" or "Não"
// (verified against the live API in 2026-05). Older docs/snippets sometimes show
// "S"/"N" — we accept both to be resilient.
//
// porte.descricao is the company size ("Micro Empresa", "Demais", etc.) and is
// kept only as a last-resort fallback for API variants that put "MEI" there.
type rfResponse struct {
	Porte struct {
		Descricao string `json:"descricao"`
	} `json:"porte"`
	Simples struct {
		MEI string `json:"mei"` // "Sim" | "Não" | "S" | "N"
	} `json:"simples"`
}

// isMEIFlag reports whether the simples.mei value indicates a MEI company.
// Accepts both the canonical cnpj.ws form ("Sim") and the abbreviated form ("S")
// in a case-insensitive manner.
func isMEIFlag(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "sim", "s", "true", "1":
		return true
	}
	return false
}

// fetchPorte calls publica.cnpj.ws and returns a cache sentinel value.
func (v *CNPJValidator) fetchPorte(ctx context.Context, cnpj string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.apiURL+"/cnpj/"+cnpj, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "NotaMEIGateway/1.0")

	resp, err := v.client.Do(req)
	if err != nil {
		// O *url.Error traz a URL, que tem o CNPJ, e este erro vai para o log.
		var erroURL *url.Error
		if errors.As(err, &erroURL) {
			err = erroURL.Err
		}
		return "", fmt.Errorf("consulta de CNPJ: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
		return "", fmt.Errorf("RF API returned HTTP %d", resp.StatusCode)
	}
	if resp.StatusCode == http.StatusNotFound {
		return cacheValInvalid, nil
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return "", err
	}

	var r rfResponse
	if err := json.Unmarshal(body, &r); err != nil {
		return "", fmt.Errorf("cnpj_validator: unmarshal: %w", err)
	}

	if isMEIFlag(r.Simples.MEI) || strings.EqualFold(r.Porte.Descricao, "MEI") {
		return cacheValMEI, nil
	}
	return cacheValNotMEI, nil
}

// sentinelToError converts a Redis cache sentinel value back to an error.
func sentinelToError(sentinel string) error {
	switch sentinel {
	case cacheValMEI:
		return nil
	case cacheValInvalid:
		// This sentinel can ONLY originate from a cnpj.ws 404 — checkDigits runs
		// BEFORE the cache lookup, so a malformed CNPJ never reaches here. Mapping
		// it to ErrCNPJNotFound (instead of ErrInvalidCNPJ) therefore also heals
		// entries already cached in Redis under the old meaning.
		return ErrCNPJNotFound
	default: // cacheValNotMEI or unknown
		return ErrNotMEI
	}
}

// checkDigits validates the two CNPJ check digits.
// cnpj must be exactly 14 ASCII digit characters.
func checkDigits(cnpj string) bool {
	if len(cnpj) != 14 {
		return false
	}
	for _, c := range cnpj {
		if c < '0' || c > '9' {
			return false
		}
	}
	// All-same-digit CNPJs are structurally invalid.
	allSame := true
	for i := 1; i < 14; i++ {
		if cnpj[i] != cnpj[0] {
			allSame = false
			break
		}
	}
	if allSame {
		return false
	}
	return calcDigit(cnpj, 12) == int(cnpj[12]-'0') &&
		calcDigit(cnpj, 13) == int(cnpj[13]-'0')
}

// calcDigit computes the CNPJ check digit at position pos (12 or 13).
func calcDigit(cnpj string, pos int) int {
	weights := []int{5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2}
	if pos == 13 {
		weights = []int{6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2}
	}
	sum := 0
	for i := 0; i < pos; i++ {
		sum += int(cnpj[i]-'0') * weights[i]
	}
	rem := sum % 11
	if rem < 2 {
		return 0
	}
	return 11 - rem
}
