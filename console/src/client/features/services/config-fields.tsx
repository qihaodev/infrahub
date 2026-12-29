import type { ServiceDefinition } from '@infrahub/infra';
import { useId, useLayoutEffect, useRef } from 'react';
import { Button } from '../../components/button.tsx';

type ConfigProps = {
  schema: ServiceDefinition['config'];
  value: Record<string, unknown>;
  onChange: (value: Record<string, unknown>) => void;
};

type Metadata = { title: string; description: string };
type Scalar = Metadata & {
  type: 'integer' | 'string';
  default?: string | number;
  minimum?: number;
  maximum?: number;
  contentMediaType?: string;
  pattern?: string;
};
type Item = Scalar | (Metadata & ServiceDefinition['config']);
type List = Metadata & {
  type: 'array';
  items: Item | (Metadata & { anyOf: Scalar[] });
  minItems?: number;
  maxItems?: number;
};

type FieldProps<T> = {
  schema: T;
  name?: string;
  required: boolean;
  value: unknown;
  onChange: (value: unknown) => void;
};

export function ConfigFields(props: ConfigProps) {
  if (!Object.keys(props.schema.properties).length)
    return <p className="text-secondary">此服务无需配置。</p>;

  return (
    <div className="min-w-0 space-y-4">
      <p className="text-xs text-secondary">清空可选项将移除该设置，留空时不写入默认值。</p>
      <ObjectFields {...props} />
    </div>
  );
}

function ObjectFields({ schema, value, onChange }: ConfigProps) {
  // TypeBox's generic properties lose the individual field types across the API boundary.
  const fields = schema.properties as Record<string, Scalar | List>;
  return Object.entries(fields).map(([name, field]) => {
    const props = {
      name,
      required: schema.required?.includes(name) === true && !Object.hasOwn(field, 'default'),
      value: value[name],
      onChange(updated: unknown) {
        const next = { ...value, [name]: updated };
        if (updated === undefined) delete next[name];
        onChange(next);
      },
    };
    return field.type === 'array' ? (
      <ArrayField key={name} schema={field} {...props} />
    ) : (
      <ScalarField key={name} schema={field} {...props} />
    );
  });
}

function Caption({ schema, name, required }: FieldProps<Metadata>) {
  return (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <span className="font-medium">{schema.title ?? name}</span>
      {name && schema.title && <code className="text-xs text-secondary">{name}</code>}
      <span className="text-xs text-secondary">{required ? '必填' : '可选'}</span>
    </span>
  );
}

function ScalarField(props: FieldProps<Scalar>) {
  const { schema, value, required, onChange } = props;
  const id = useId();
  const integer = schema.type === 'integer';
  const control = {
    id,
    required,
    value: typeof value === 'number' || typeof value === 'string' ? value : '',
    placeholder: schema.default === undefined ? undefined : `默认：${schema.default}`,
    'aria-describedby': `${id}-help`,
    autoComplete: 'off',
    spellCheck: false,
    autoCapitalize: 'none',
  };

  return (
    <div className="min-w-0 space-y-1.5">
      <label className="block" htmlFor={id}>
        <Caption {...props} />
      </label>
      {schema.contentMediaType === 'text/plain' ? (
        <textarea
          {...control}
          className="field h-44 w-full resize-y py-2 font-mono text-foreground"
          onChange={(event) => onChange(event.target.value || undefined)}
        />
      ) : (
        <input
          {...control}
          className="field w-full text-foreground"
          type={integer ? 'number' : 'text'}
          min={schema.minimum}
          max={schema.maximum}
          pattern={schema.pattern?.replaceAll('-]', '\\-]')}
          onChange={({ currentTarget: input }) => {
            if (input.validity.badInput) return;
            if (!input.value) onChange(undefined);
            else onChange(integer ? input.valueAsNumber : input.value);
          }}
        />
      )}
      <p id={`${id}-help`} className="text-xs leading-relaxed text-secondary">
        {schema.description}
        {schema.minimum !== undefined && ` 最小值 ${schema.minimum}。`}
        {schema.maximum !== undefined && ` 最大值 ${schema.maximum}。`}
      </p>
    </div>
  );
}

// An empty numeric row must stay distinct from an empty string in a union.
function emptyItem(item: Item) {
  if (item.type === 'object') return {};
  return item.type === 'integer' ? null : '';
}

function itemType(value: unknown) {
  if (value === null || typeof value === 'number') return 'integer';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'object' && !Array.isArray(value)) return 'object';
}

function ArrayField(props: FieldProps<List>) {
  const { schema, value, onChange } = props;
  const choices = 'anyOf' in schema.items ? schema.items.anyOf : [schema.items];
  const rows: unknown[] = Array.isArray(value) ? value : [];
  const group = useRef<HTMLFieldSetElement>(null);
  const focusRow = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (focusRow.current === null) return;
    const row = group.current?.querySelectorAll('[data-row]')[focusRow.current];
    const target =
      row?.querySelector('input, textarea') ?? group.current?.querySelector('[data-add]');
    if (target instanceof HTMLElement) target.focus();
    focusRow.current = null;
  }, [rows.length]);

  if (value !== undefined && !Array.isArray(value))
    return <p role="alert">{schema.title} 不是列表，已保留原值。</p>;

  return (
    <fieldset ref={group} className="min-w-0 space-y-3">
      <legend className="mb-1.5">
        <Caption {...props} />
      </legend>
      <p className="text-xs leading-relaxed text-secondary">
        {schema.description}
        {rows.length < (schema.minItems ?? 0) && ` 请至少添加 ${schema.minItems} 项。`}
      </p>
      {rows.map((row, index) => {
        const item = choices.find((choice) => choice.type === itemType(row));
        function update(updated: unknown) {
          if (item) onChange(rows.with(index, updated ?? emptyItem(item)));
        }
        return (
          <div key={index} data-row className="min-w-0 space-y-3 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-secondary">
                {schema.items.title} {index + 1}
              </span>
              <Button
                variant="ghost"
                className="h-8 px-2"
                aria-label={`移除${schema.items.title} ${index + 1}`}
                onClick={() => {
                  focusRow.current = Math.min(index, rows.length - 2);
                  const remaining = rows.toSpliced(index, 1);
                  onChange(remaining.length || props.required ? remaining : undefined);
                }}
              >
                移除
              </Button>
            </div>
            {!item ? (
              <p role="alert">不支持此项的类型，已保留原值。</p>
            ) : item.type === 'object' ? (
              <ObjectFields
                schema={item}
                value={row as Record<string, unknown>}
                onChange={update}
              />
            ) : (
              <ScalarField schema={item} required value={row} onChange={update} />
            )}
          </div>
        );
      })}
      <div className="flex flex-wrap gap-2">
        {choices.map((choice) => (
          <Button
            key={choice.type}
            data-add
            disabled={schema.maxItems !== undefined && rows.length >= schema.maxItems}
            onClick={() => {
              focusRow.current = rows.length;
              onChange([...rows, emptyItem(choice)]);
            }}
          >
            添加{choice.title}
          </Button>
        ))}
      </div>
    </fieldset>
  );
}
