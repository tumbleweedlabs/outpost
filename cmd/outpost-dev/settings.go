package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	envDataDir     = "OUTPOST_DEV_DATA_DIR"
	envHost        = "OUTPOST_DEV_HOST"
	envPort        = "OUTPOST_DEV_PORT"
	envBackendPort = "OUTPOST_DEV_BACKEND_PORT"

	hostAuto = "auto"
)

// settings describes one live Instance: the checkout it builds, where its data
// lives and the address it is served at.
type settings struct {
	Repo        string
	DataDir     string
	Host        string // "auto", or the host to put in the address
	Port        int
	BackendPort int

	// outboundIP reports this machine's network IP. Tests replace it.
	outboundIP func() (string, error)
}

func loadSettings(repo string, getenv func(string) string, homeDir func() (string, error)) (settings, error) {
	if _, err := os.Stat(filepath.Join(repo, "cmd", "outpost", "main.go")); err != nil {
		return settings{}, errors.New("run this from the root of an Outpost checkout")
	}
	cfg := settings{Repo: repo, Host: hostAuto, Port: 5173, BackendPort: 18080, outboundIP: outboundIP}
	cfg.DataDir = getenv(envDataDir)
	if cfg.DataDir == "" {
		home, err := homeDir()
		if err != nil {
			return settings{}, fmt.Errorf("find the home folder for the dev data: %w", err)
		}
		cfg.DataDir = filepath.Join(home, "outpost-dev-data")
	}
	dataDir, err := filepath.Abs(cfg.DataDir)
	if err != nil {
		return settings{}, err
	}
	cfg.DataDir = dataDir
	if host := strings.TrimSpace(getenv(envHost)); host != "" {
		if _, _, err := net.SplitHostPort(host); err == nil {
			return settings{}, fmt.Errorf("%s is a host with no port, got %q; the port is %s", envHost, host, envPort)
		}
		// An IPv6 address is written bare here; the address adds the brackets.
		if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
			host = host[1 : len(host)-1]
		}
		cfg.Host = host
	}
	for _, port := range []struct {
		env    string
		target *int
	}{{envPort, &cfg.Port}, {envBackendPort, &cfg.BackendPort}} {
		raw := getenv(port.env)
		if raw == "" {
			continue
		}
		value, err := strconv.Atoi(raw)
		if err != nil || value < 1 || value > 65535 {
			return settings{}, fmt.Errorf("%s must be a port number, got %q", port.env, raw)
		}
		*port.target = value
	}
	if cfg.Port == cfg.BackendPort {
		return settings{}, fmt.Errorf("%s and %s must differ", envPort, envBackendPort)
	}
	return cfg, nil
}

// resolveHost returns the host to serve at right now. With "auto" that is this
// machine's network IP, so other devices can reach the Instance, or localhost
// when the machine is offline.
func (s settings) resolveHost() string {
	if s.Host != hostAuto {
		return s.Host
	}
	ip, err := s.outboundIP()
	if err != nil || ip == "" {
		return "localhost"
	}
	return ip
}

// publicURL is the address of the live Instance. It is always HTTPS, with the
// runner's own certificate (tls.go).
func (s settings) publicURL(host string) string {
	return "https://" + net.JoinHostPort(host, strconv.Itoa(s.Port))
}

func (s settings) backendURL() string {
	return "http://" + s.backendAddr()
}

func (s settings) backendAddr() string {
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(s.BackendPort))
}

// stateDir holds what the runner itself writes: built binaries, logs and
// snapshots. It sits inside the data folder so one folder holds everything.
func (s settings) stateDir() string     { return filepath.Join(s.DataDir, ".dev") }
func (s settings) binDir() string       { return filepath.Join(s.stateDir(), "bin") }
func (s settings) snapshotsDir() string { return filepath.Join(s.stateDir(), "snapshots") }
func (s settings) logPath() string      { return filepath.Join(s.stateDir(), "dev.log") }
func (s settings) seenPath() string     { return filepath.Join(s.stateDir(), "migrations-seen") }

// outboundIP asks the routing table which local address reaches the network.
// Connecting a UDP socket sends nothing.
func outboundIP() (string, error) {
	conn, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return "", err
	}
	defer conn.Close()
	addr, ok := conn.LocalAddr().(*net.UDPAddr)
	if !ok || addr.IP.IsLoopback() || addr.IP.IsUnspecified() {
		return "", errors.New("no network address")
	}
	return addr.IP.String(), nil
}
