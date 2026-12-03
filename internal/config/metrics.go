package config

import (
	"fmt"
	"net"
	"strconv"
	"strings"
)

const (
	MetricsEnabledKey        = "metrics.enabled"
	MetricsListenAddrKey     = "metrics.listen_addr"
	DefaultMetricsListenAddr = "127.0.0.1:9090"
)

// MetricsSettings holds configuration for the dedicated opt-in Prometheus
// /metrics HTTP listener.
type MetricsSettings struct {
	Enabled    bool
	ListenAddr string
}

func metricsFields() []FieldSpec {
	return []FieldSpec{
		{
			Key:             MetricsEnabledKey,
			EnvVar:          "OUTPOST_METRICS_ENABLED",
			Type:            TypeBool,
			Default:         false,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Enable the dedicated internal Prometheus /metrics HTTP listener (off by default; never mounted on the main port).",
		},
		{
			Key:             MetricsListenAddrKey,
			EnvVar:          "OUTPOST_METRICS_LISTEN_ADDR",
			Type:            TypeString,
			Default:         DefaultMetricsListenAddr,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "TCP address the dedicated Prometheus /metrics listener binds to when metrics.enabled is true (default 127.0.0.1:9090).",
		},
	}
}

func (m *MetricsSettings) assign(key string, val any) bool {
	switch key {
	case MetricsEnabledKey:
		m.Enabled = val.(bool)
	case MetricsListenAddrKey:
		m.ListenAddr = val.(string)
	default:
		return false
	}
	return true
}

func (m *MetricsSettings) validate() error {
	m.ListenAddr = strings.TrimSpace(m.ListenAddr)
	if m.ListenAddr == "" {
		return fmt.Errorf("config %s must not be empty", MetricsListenAddrKey)
	}
	_, portStr, err := net.SplitHostPort(m.ListenAddr)
	if err != nil {
		return fmt.Errorf("config %s %q must be a valid host:port address: %w", MetricsListenAddrKey, m.ListenAddr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("config %s %q must specify a numeric TCP port between 0 and 65535", MetricsListenAddrKey, m.ListenAddr)
	}
	return nil
}
