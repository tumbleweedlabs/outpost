package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
)

func main() {
	if err := runWithCollector(os.Args[1:], os.Stdout, os.Stderr, collectAll); err != nil {
		fmt.Fprintf(os.Stderr, "outpost-notices: %v\n", err)
		os.Exit(1)
	}
}

func runWithCollector(args []string, stdout, stderr io.Writer, collect func(root string) (Input, error)) error {
	if len(args) == 0 {
		return errors.New("usage: outpost-notices <generate|check> [--root <dir>]")
	}
	subcmd := args[0]
	fs := flag.NewFlagSet("outpost-notices "+subcmd, flag.ContinueOnError)
	fs.SetOutput(stderr)
	root := fs.String("root", ".", "repository root directory")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return fmt.Errorf("unexpected arguments: %v", fs.Args())
	}

	switch subcmd {
	case "generate", "check":
	default:
		return fmt.Errorf("unknown subcommand %q (expected generate or check)", subcmd)
	}

	input, err := collect(*root)
	if err != nil {
		return err
	}
	files, err := Render(input)
	if err != nil {
		return err
	}

	if subcmd == "generate" {
		if err := WriteOutputs(*root, files); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Generated NOTICE and %d files under notices/ (%d Go, %d web dependencies)\n",
			len(files)-1, len(input.GoDeps), len(input.WebDeps))
		return nil
	}

	diffs, err := CheckOutputs(*root, files)
	if err != nil {
		return err
	}
	if len(diffs) > 0 {
		fmt.Fprintln(stderr, "Generated notices are out of date:")
		for _, d := range diffs {
			fmt.Fprintf(stderr, "  - %s\n", d)
		}
		fmt.Fprintln(stderr, "Run `make generate-notices` and commit the updated files.")
		return errors.New("generated notices differ from repository files")
	}
	fmt.Fprintf(stdout, "Notices are up to date (%d Go, %d web dependencies)\n", len(input.GoDeps), len(input.WebDeps))
	return nil
}
