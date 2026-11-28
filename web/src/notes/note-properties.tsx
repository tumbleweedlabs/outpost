import { Fragment, useId, useMemo, useState, type FormEvent } from 'react';
import { isMap, isScalar, isSeq, parseDocument, Scalar } from 'yaml';

export interface SourcePatch {
  from: number;
  to: number;
  insert: string;
}

interface PropertyField {
  label: string;
  range: [number, number];
  value: string | number | boolean;
  style: Scalar.Type | undefined;
}

interface PropertiesModel {
  fields: PropertyField[];
  count?: number;
  editable: boolean;
  limited?: boolean;
  canAdd: boolean;
  keys: string[];
}

function fieldsFor(source: string): PropertiesModel {
  const yaml = parseDocument(source);
  if (yaml.errors.length || (yaml.contents && !isMap(yaml.contents) &&
    !(isScalar(yaml.contents) && yaml.contents.value === null && !yaml.contents.source))) {
    return { fields: [], editable: false, canAdd: false, keys: [] };
  }
  const map = isMap(yaml.contents) ? yaml.contents : undefined;
  const fields: PropertyField[] = [];
  let limited = false;
  const keys: string[] = [];
  for (const { key, value } of map?.items ?? []) {
    if (!isScalar(key) || typeof key.value !== 'string') {
      limited = true;
      continue;
    }
    const keyName = key.value;
    keys.push(keyName);
    const nodes = isSeq(value) && !value.anchor && !value.tag ? value.items : [value];
    if (isSeq(value)) limited = true;
    nodes.forEach((node, index) => {
      if (!isScalar(node) || !node.range || node.anchor || node.tag ||
        !['string', 'number', 'boolean'].includes(typeof node.value) ||
        node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED ||
        /[\r\n]/.test(source.slice(node.range[0], node.range[1]))) {
        limited = true;
        return;
      }
      fields.push({
        label: isSeq(value) ? `${keyName} item ${index + 1}` : keyName,
        range: [node.range[0], node.range[1]],
        value: node.value as PropertyField['value'],
        style: node.type,
      });
    });
  }
  return { fields, count: map?.items.length ?? 0, editable: true, limited, canAdd: !map?.flow, keys };
}

function stringScalar(value: string, style?: Scalar.Type) {
  if (style === Scalar.QUOTE_SINGLE) return "'" + value.replaceAll("'", "''") + "'";
  if (style !== Scalar.QUOTE_DOUBLE && value && value.trim() === value && !/[#:\[\]{},'"\r\n]/.test(value)) {
    const parsed = parseDocument(value);
    if (!parsed.errors.length && isScalar(parsed.contents) && parsed.contents.value === value) return value;
  }
  return JSON.stringify(value);
}

function scalarPatch(field: PropertyField, value: string | boolean): SourcePatch | undefined {
  if (String(value) === String(field.value)) return;
  let insert: string;
  if (typeof field.value === 'number') {
    const number = String(value).trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(number) || !Number.isFinite(Number(number))) {
      throw new Error(`Enter a number for ${field.label}.`);
    }
    // Write a decimal literal even when the user's input has leading zeroes.
    insert = String(Number(number));
  } else {
    insert = typeof value === 'boolean' ? String(value) : stringScalar(value, field.style);
  }
  return { from: field.range[0], to: field.range[1], insert };
}

interface NotePropertiesProps {
  yaml: string;
  hasFrontmatter: boolean;
  incomplete: boolean;
  disabled: boolean;
  onApply: (patches: readonly SourcePatch[]) => void;
  onRaw: () => void;
  lineBreak: string;
  summaryID: string;
}

export function NoteProperties(props: NotePropertiesProps) {
  const [open, setOpen] = useState(false);
  const model = useMemo(() => fieldsFor(props.yaml), [props.yaml]);
  return (
    <details className="notes-properties" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary id={props.summaryID}>
        {props.incomplete || model.count === undefined ? 'Properties' : `Properties (${model.count})`}
      </summary>
      {open && <PropertyForm key={props.yaml} {...props} model={model} />}
    </details>
  );
}

function PropertyForm({ yaml, hasFrontmatter, incomplete, disabled, onApply, onRaw, lineBreak, summaryID, model }:
  NotePropertiesProps & { model: PropertiesModel }) {
  const id = useId();
  const [error, setError] = useState('');

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const data = new FormData(event.currentTarget);
    try {
      const patches = model.fields.flatMap((field, index) => {
        const entry = data.get(String(index));
        const value = typeof field.value === 'boolean' ? entry === 'on' : String(entry ?? '');
        const patch = scalarPatch(field, value);
        return patch ? [patch] : [];
      });
      const name = String(data.get('new-name') ?? '').trim();
      const value = String(data.get('new-value') ?? '');
      if (name || value) {
        if (!name) throw new Error('Enter a name for the new property.');
        if (model.keys.includes(name)) throw new Error('A property with that name already exists.');
        if (name === '<<' || /[\r\n]/.test(name)) throw new Error('Use a different property name.');
        patches.push({
          from: yaml.length, to: yaml.length,
          insert: `${stringScalar(name)}: ${stringScalar(value)}${lineBreak}`,
        });
      }
      if (patches.length) onApply(patches);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not apply properties.');
    }
  }

  return (
    <div className="notes-properties-content">
      {model.editable && !incomplete ? (
        <form aria-labelledby={summaryID} onSubmit={apply} onInput={() => setError('')}>
          {model.fields.map((field, index) => {
            const inputID = `${id}-${index}`;
            const name = String(index);
            if (typeof field.value === 'boolean') return (
              <div className="notes-property-checkbox" key={index}>
                <input id={inputID} name={name} type="checkbox" defaultChecked={field.value} disabled={disabled} />
                <label htmlFor={inputID}>{field.label}</label>
              </div>
            );
            return (
              <Fragment key={index}>
                <label htmlFor={inputID}>{field.label}</label>
                <input id={inputID} name={name} type="text" defaultValue={String(field.value)}
                  inputMode={typeof field.value === 'number' ? 'decimal' : undefined} disabled={disabled} />
              </Fragment>
            );
          })}
          {model.canAdd && (
            <fieldset className="notes-property-new" disabled={disabled}>
              <legend>Add a text property</legend>
              <label htmlFor={`${id}-name`}>Property name</label>
              <input id={`${id}-name`} name="new-name" type="text" />
              <label htmlFor={`${id}-value`}>Property value</label>
              <input id={`${id}-value`} name="new-value" type="text" />
            </fieldset>
          )}
          {model.limited && <p>For complex values or changes to list structure, edit raw YAML.</p>}
          {error && <p role="alert" className="inline-error">{error}</p>}
          {(model.fields.length > 0 || model.canAdd) &&
            <button type="submit" className="secondary-button" disabled={disabled}>Apply properties</button>}
        </form>
      ) : <p>Open raw YAML to edit this frontmatter.</p>}
      {(hasFrontmatter || !model.editable) &&
        <button type="button" className="secondary-button" onClick={onRaw}>Edit raw YAML</button>}
    </div>
  );
}
