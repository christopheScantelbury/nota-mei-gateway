package config

import "testing"

func TestSiteURL(t *testing.T) {
	for valor, quer := range map[string]string{
		"":                            DefaultSiteURL,
		"   ":                         DefaultSiteURL,
		"https://site.example.com":    "https://site.example.com",
		" https://site.example.com/ ": "https://site.example.com",
	} {
		t.Setenv("APP_SITE_URL", valor)
		if got := siteURL(); got != quer {
			t.Errorf("APP_SITE_URL=%q: got %q, quer %q", valor, got, quer)
		}
	}
}
