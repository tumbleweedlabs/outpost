package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

// cliContext carries the context, environment, and standard streams for one
// command run. Commands read from cliContext instead of os.Environ or
// os.Stdin/os.Stdout/os.Stderr so they can run in-process and in parallel.
type cliContext struct {
	ctx    context.Context
	env    map[string]string
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer
}

// command describes one top-level outpost subcommand (or a subcommand inside a
// command's own commandRegistry).
//
// Each command lives in its own file under cmd/outpost/ and registers itself
// from init() via registerCommand. Adding a command requires only adding that
// file; dispatch and usage output update automatically.
type command struct {
	name      string
	usage     []string
	usageFunc func() []string
	run       func(cli cliContext, args []string) error
}

// commandRegistry stores registered commands keyed by name.
type commandRegistry map[string]command

var commands = commandRegistry{}

func registerCommand(cmd command) {
	commands.register(cmd)
}

func (r commandRegistry) register(cmd command) {
	if cmd.name == "" {
		panic("cmd/outpost: command name must not be empty")
	}
	if cmd.run == nil {
		panic(fmt.Sprintf("cmd/outpost: command %q has nil run function", cmd.name))
	}
	if len(cmd.usage) == 0 && cmd.usageFunc == nil {
		panic(fmt.Sprintf("cmd/outpost: command %q must provide at least one usage line", cmd.name))
	}
	switch cmd.name {
	case "-h", "--help", "help":
		panic(fmt.Sprintf("cmd/outpost: command name %q is reserved", cmd.name))
	}
	if _, exists := r[cmd.name]; exists {
		panic(fmt.Sprintf("cmd/outpost: duplicate command %q", cmd.name))
	}
	r[cmd.name] = cmd
}

func (r commandRegistry) dispatch(cli cliContext, args []string) error {
	if len(args) == 0 {
		r.printUsage(cli.stderr)
		return errors.New("missing command")
	}
	switch args[0] {
	case "-h", "--help", "help":
		r.printUsage(cli.stdout)
		return nil
	}
	cmd, ok := r[args[0]]
	if !ok {
		r.printUsage(cli.stderr)
		return fmt.Errorf("unknown command %q", args[0])
	}
	return cmd.run(cli, args[1:])
}

func (r commandRegistry) usageLines() []string {
	names := make([]string, 0, len(r))
	for name := range r {
		names = append(names, name)
	}
	slices.Sort(names)

	var lines []string
	for _, name := range names {
		cmd := r[name]
		if cmd.usageFunc != nil {
			lines = append(lines, cmd.usageFunc()...)
		} else {
			lines = append(lines, cmd.usage...)
		}
	}
	return lines
}

func (r commandRegistry) printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage:")
	for _, line := range r.usageLines() {
		fmt.Fprintf(w, "  %s\n", line)
	}
}

// exitCodeError lets a command choose a specific non-zero exit status and,
// when err is nil, omit the default "outpost: <err>" line on stderr.
type exitCodeError struct {
	code int
	err  error
}

func (e *exitCodeError) Error() string {
	if e.err == nil {
		return fmt.Sprintf("exit status %d", e.code)
	}
	return e.err.Error()
}

func (e *exitCodeError) Unwrap() error {
	return e.err
}

func main() {
	os.Exit(run(context.Background(), os.Args[1:], config.EnvMapFromOS(), os.Stdin, os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, env map[string]string, stdin io.Reader, stdout, stderr io.Writer) int {
	return commands.run(ctx, args, env, stdin, stdout, stderr)
}

func (r commandRegistry) run(ctx context.Context, args []string, env map[string]string, stdin io.Reader, stdout, stderr io.Writer) int {
	if ctx == nil {
		ctx = context.Background()
	}
	if stdin == nil {
		stdin = strings.NewReader("")
	}
	if stdout == nil {
		stdout = io.Discard
	}
	if stderr == nil {
		stderr = io.Discard
	}
	err := r.dispatch(cliContext{
		ctx:    ctx,
		env:    env,
		stdin:  stdin,
		stdout: stdout,
		stderr: stderr,
	}, args)
	if err == nil {
		return 0
	}
	var exitErr *exitCodeError
	if errors.As(err, &exitErr) {
		if err != exitErr {
			fmt.Fprintf(stderr, "outpost: %v\n", err)
		} else if exitErr.err != nil {
			fmt.Fprintf(stderr, "outpost: %v\n", exitErr.err)
		}
		if exitErr.code != 0 {
			return exitErr.code
		}
		return 1
	}
	fmt.Fprintf(stderr, "outpost: %v\n", err)
	return 1
}
