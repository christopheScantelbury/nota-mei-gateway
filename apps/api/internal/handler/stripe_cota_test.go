package handler

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// txQueFalha responde com o mesmo erro a toda leitura.
type txQueFalha struct {
	pgx.Tx
	err error
}

func (t txQueFalha) QueryRow(context.Context, string, ...any) pgx.Row { return linhaQueFalha{t.err} }

type linhaQueFalha struct{ err error }

func (l linhaQueFalha) Scan(...any) error { return l.err }

// Falha de leitura volta como erro, para o Stripe reenviar o evento. Não achar a linha
// não é falha.
func TestCotaAposUpgrade_FalhaDeLeituraVoltaComoErro(t *testing.T) {
	foraDoAr := errors.New("banco fora do ar")
	semBanco, vazio := txQueFalha{err: foraDoAr}, txQueFalha{err: pgx.ErrNoRows}

	if _, err := estaEmTrial(context.Background(), semBanco, uuid.New()); !errors.Is(err, foraDoAr) {
		t.Errorf("estaEmTrial: erro = %v", err)
	}
	if trial, err := estaEmTrial(context.Background(), vazio, uuid.New()); err != nil || !trial {
		t.Errorf("sem linha do mês: trial = %t, erro = %v; quero true sem erro", trial, err)
	}
	if err := recalcularCotaAposUpgrade(context.Background(), semBanco, uuid.New(), uuid.New()); !errors.Is(err, foraDoAr) {
		t.Errorf("recalcularCotaAposUpgrade: erro = %v", err)
	}
	if err := recalcularCotaAposUpgrade(context.Background(), vazio, uuid.New(), uuid.New()); err != nil {
		t.Errorf("plano que não está no banco: erro = %v, quero nenhum", err)
	}
}
