package main

import (
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

func init() {
	registerCommand(command{
		name:  "openapi",
		usage: []string{"outpost openapi dump"},
		run:   runOpenAPI,
	})
}

func runOpenAPI(cli cliContext, args []string) error {
	if len(args) == 0 || args[0] != "dump" {
		fmt.Fprintln(cli.stderr, "Usage: outpost openapi dump")
		return errors.New("expected 'outpost openapi dump'")
	}
	data, err := httpapi.DumpOpenAPIJSON()
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(cli.stdout, "%s\n", data)
	return err
}
