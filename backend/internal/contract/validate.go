package contract

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed WireSchema.json
var wireSchemaJSON []byte

var clientEvent struct {
	once   sync.Once
	schema *jsonschema.Schema
	err    error
}

func ValidateClientEvent(data []byte) error {
	clientEvent.once.Do(func() {
		schema, err := jsonschema.UnmarshalJSON(bytes.NewReader(wireSchemaJSON))
		if err != nil {
			clientEvent.err = err
			return
		}
		compiler := jsonschema.NewCompiler()
		if err = compiler.AddResource("WireSchema.json", schema); err != nil {
			clientEvent.err = err
			return
		}
		clientEvent.schema, clientEvent.err = compiler.Compile("WireSchema.json#/$defs/ClientEvent")
	})
	if clientEvent.err != nil {
		return clientEvent.err
	}
	var document any
	if err := json.Unmarshal(data, &document); err != nil {
		return err
	}
	return clientEvent.schema.Validate(document)
}
