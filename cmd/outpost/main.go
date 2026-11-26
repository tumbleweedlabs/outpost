package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "outpost: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		printUsage(stderr)
		return errors.New("missing command (expected 'serve' or 'openapi dump')")
	}

	switch args[0] {
	case "serve":
		return runServe(args[1:], stdout)
	case "openapi":
		return runOpenAPI(args[1:], stdout, stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return nil
	default:
		printUsage(stderr)
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func runServe(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var configPath string
	fs.StringVar(&configPath, "config", "", "Path to optional outpost.toml configuration file")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	inst, err := app.New(app.Options{
		Env:      config.EnvMapFromOS(),
		TOMLPath: configPath,
		LogSink:  stdout,
	})
	if err != nil {
		return err
	}
	defer func() {
		_ = inst.Close()
	}()

	if err := inst.Start(ctx); err != nil {
		return err
	}
	return inst.Serve(ctx)
}

func runOpenAPI(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "dump" {
		fmt.Fprintln(stderr, "Usage: outpost openapi dump")
		return errors.New("expected 'outpost openapi dump'")
	}
	data, err := httpapi.DumpOpenAPIJSON()
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(stdout, "%s\n", data)
	return err
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  outpost serve [--config outpost.toml]")
	fmt.Fprintln(w, "  outpost openapi dump")
}
