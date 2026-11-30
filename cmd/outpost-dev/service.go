package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

// serviceLabel names the macOS login service that keeps the live Instance up.
const serviceLabel = "com.tumbleweedlabs.outpost-dev"

// How long a stopped service gets to let go of the dev data.
const serviceStopTimeout = 20 * time.Second

func servicePlistPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", serviceLabel+".plist"), nil
}

func serviceDomain() string { return "gui/" + strconv.Itoa(os.Getuid()) }

func requireMacOS() error {
	if runtime.GOOS != "darwin" {
		return errors.New("the login service is macOS only; run `make dev` in a terminal instead")
	}
	return nil
}

// installService builds the runner into the data folder and registers it to
// start at login and restart if it stops.
func installService(cfg settings, stdout io.Writer) error {
	if err := requireMacOS(); err != nil {
		return err
	}
	plistPath, err := servicePlistPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(cfg.binDir(), 0o750); err != nil {
		return err
	}
	runner := filepath.Join(cfg.binDir(), "outpost-dev")
	build := exec.Command("go", "build", "-o", runner, "./cmd/outpost-dev")
	build.Dir = cfg.Repo
	if output, err := build.CombinedOutput(); err != nil {
		return fmt.Errorf("build the runner: %w\n%s", err, output)
	}
	plist := renderServicePlist(cfg, runner, os.Getenv("PATH"))
	if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
		return err
	}
	if serviceLoaded() {
		if err := stopService(cfg); err != nil {
			return err
		}
	}
	if err := os.WriteFile(plistPath, plist, 0o644); err != nil {
		return err
	}
	if err := startService(plistPath); err != nil {
		return err
	}
	fmt.Fprintf(stdout, "The live Instance now starts at login and follows %s.\n", cfg.Repo)
	fmt.Fprintf(stdout, "Address: %s\n", cfg.publicURL(cfg.resolveHost()))
	fmt.Fprintf(stdout, "Log:     %s (`make dev-logs`)\n", cfg.logPath())
	return nil
}

func uninstallService(cfg settings, stdout io.Writer) error {
	if err := requireMacOS(); err != nil {
		return err
	}
	plistPath, err := servicePlistPath()
	if err != nil {
		return err
	}
	if serviceLoaded() {
		if err := stopService(cfg); err != nil {
			return err
		}
	}
	if err := os.Remove(plistPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	fmt.Fprintln(stdout, "Removed the login service. The dev data is untouched.")
	return nil
}

// withStoppedInstance runs fn while the login service, if there is one, is
// stopped, and starts it again afterwards. A `make dev` in a terminal has to
// be stopped by hand; fn fails on the data lock when it is still running.
func withStoppedInstance(cfg settings, stdout io.Writer, fn func() error) (err error) {
	if runtime.GOOS != "darwin" || !serviceLoaded() {
		return fn()
	}
	plistPath, err := servicePlistPath()
	if err != nil {
		return err
	}
	fmt.Fprintln(stdout, "stopping the live Instance")
	if err := stopService(cfg); err != nil {
		return err
	}
	defer func() {
		fmt.Fprintln(stdout, "starting the live Instance")
		if startErr := startService(plistPath); startErr != nil && err == nil {
			err = startErr
		}
	}()
	return fn()
}

func serviceLoaded() bool {
	return exec.Command("launchctl", "print", serviceDomain()+"/"+serviceLabel).Run() == nil
}

func startService(plistPath string) error {
	if output, err := exec.Command("launchctl", "bootstrap", serviceDomain(), plistPath).CombinedOutput(); err != nil {
		return fmt.Errorf("start the login service: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

// stopService unloads the service and waits until its backend has let go of
// the dev data, which launchctl does not wait for.
func stopService(cfg settings) error {
	// bootout reports an error when the service is already on its way out.
	_ = exec.Command("launchctl", "bootout", serviceDomain()+"/"+serviceLabel).Run()
	deadline := time.Now().Add(serviceStopTimeout)
	for {
		if !serviceLoaded() {
			if lock, err := db.LockDataDir(cfg.DataDir); err == nil {
				return lock.Close()
			}
		}
		if time.Now().After(deadline) {
			return errors.New("the live Instance did not stop; check `make dev-logs`")
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// renderServicePlist writes the launchd job. launchd starts jobs with a bare
// PATH, so the PATH of the installing shell is recorded for go, node and the
// media tools.
func renderServicePlist(cfg settings, runner, path string) []byte {
	var out bytes.Buffer
	text := func(value string) string {
		var escaped bytes.Buffer
		_ = xml.EscapeText(&escaped, []byte(value))
		return escaped.String()
	}
	str := func(indent, value string) { fmt.Fprintf(&out, "%s<string>%s</string>\n", indent, text(value)) }
	key := func(indent, name string) { fmt.Fprintf(&out, "%s<key>%s</key>\n", indent, text(name)) }

	out.WriteString(xml.Header)
	out.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	out.WriteString("<plist version=\"1.0\">\n<dict>\n")
	key("\t", "Label")
	str("\t", serviceLabel)
	key("\t", "ProgramArguments")
	out.WriteString("\t<array>\n")
	str("\t\t", runner)
	str("\t\t", "run")
	out.WriteString("\t</array>\n")
	key("\t", "WorkingDirectory")
	str("\t", cfg.Repo)
	key("\t", "EnvironmentVariables")
	out.WriteString("\t<dict>\n")
	for _, variable := range [][2]string{
		{"PATH", path},
		{envDataDir, cfg.DataDir},
		{envHost, cfg.Host},
		{envPort, strconv.Itoa(cfg.Port)},
		{envBackendPort, strconv.Itoa(cfg.BackendPort)},
	} {
		key("\t\t", variable[0])
		str("\t\t", variable[1])
	}
	out.WriteString("\t</dict>\n")
	key("\t", "RunAtLoad")
	out.WriteString("\t<true/>\n")
	key("\t", "KeepAlive")
	out.WriteString("\t<true/>\n")
	key("\t", "ThrottleInterval")
	out.WriteString("\t<integer>10</integer>\n")
	key("\t", "StandardOutPath")
	str("\t", cfg.logPath())
	key("\t", "StandardErrorPath")
	str("\t", cfg.logPath())
	out.WriteString("</dict>\n</plist>\n")
	return out.Bytes()
}
