// Command outpost-dev runs a live development Instance: the Go backend and the
// Vite dev server behind one HTTPS address, with no Docker. A UI edit hot-reloads in
// the browser and a Go edit rebuilds and restarts the backend.
//
// It is a development tool. Releases ship cmd/outpost only.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
)

const usage = `Usage: outpost-dev <command>

Commands:
  run         Start the live Instance and keep it up to date with the checkout
  snapshot    Save a copy of the dev data
  restore     Put a snapshot back (the newest one, or the one named)
  snapshots   List saved snapshots
  install     Start the live Instance at login and keep it running (macOS)
  uninstall   Remove the login service
  address     Print the address the live Instance is served at

Settings (environment):
  OUTPOST_DEV_DATA_DIR       Instance data folder (default ~/outpost-dev-data)
  OUTPOST_DEV_HOST           Host in the address: "auto" for this machine's
                             network IP (default), "localhost", or a name
  OUTPOST_DEV_PORT           Port of the address (default 5173)
  OUTPOST_DEV_BACKEND_PORT   Loopback port of the backend (default 18080)

The address is HTTPS with a self-signed certificate. Its certificate authority
is .dev/tls/ca.crt in the data folder: trust it once on a device to stop that
device's browser warning.
`

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "outpost-dev:", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return errors.New("missing command")
	}
	if args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(stdout, usage)
		return nil
	}
	repo, err := os.Getwd()
	if err != nil {
		return err
	}
	cfg, err := loadSettings(repo, os.Getenv, os.UserHomeDir)
	if err != nil {
		return err
	}
	switch args[0] {
	case "run":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		return newSupervisor(cfg, stdout).run(ctx)
	case "snapshot":
		return withStoppedInstance(cfg, stdout, func() error {
			name, err := takeSnapshot(cfg, "manual")
			if err == nil {
				fmt.Fprintln(stdout, "saved snapshot", name)
			}
			return err
		})
	case "restore":
		name := ""
		if len(args) > 1 {
			name = args[1]
		}
		return withStoppedInstance(cfg, stdout, func() error {
			restored, err := restoreSnapshot(cfg, name)
			if err == nil {
				fmt.Fprintln(stdout, "restored snapshot", restored)
			}
			return err
		})
	case "snapshots":
		names, err := listSnapshots(cfg)
		if err != nil {
			return err
		}
		for _, name := range names {
			fmt.Fprintln(stdout, name)
		}
		return nil
	case "install":
		return installService(cfg, stdout)
	case "uninstall":
		return uninstallService(cfg, stdout)
	case "address":
		fmt.Fprintln(stdout, cfg.publicURL(cfg.resolveHost()))
		return nil
	default:
		fmt.Fprint(stderr, usage)
		return fmt.Errorf("unknown command %q", args[0])
	}
}
