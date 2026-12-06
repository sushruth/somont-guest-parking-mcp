/**
 * A tiny, zod-shaped schema helper: just what the tools need.
 * Each schema yields a JSON Schema (for tools/list) and validates input.
 */

export class Schema<T> {
  constructor(
    readonly json: Record<string, unknown>,
    private check: (v: unknown, key: string) => T,
    readonly isOptional = false,
    readonly defaultValue?: unknown,
  ) {}

  parse(v: unknown, key: string): T {
    if (v === undefined || v === null) {
      if (this.defaultValue !== undefined) return this.defaultValue as T;
      if (this.isOptional) return undefined as T;
      throw new Error(`${key} is required`);
    }
    return this.check(v, key);
  }

  private with(json: Record<string, unknown>, check = this.check, opt = this.isOptional, def = this.defaultValue) {
    return new Schema<any>({ ...this.json, ...json }, check, opt, def);
  }

  optional(): Schema<T | undefined> {
    return this.with({}, this.check, true);
  }
  default(v: NonNullable<T>): Schema<NonNullable<T>> {
    return this.with({ default: v }, this.check, true, v);
  }
  describe(description: string): Schema<T> {
    return this.with({ description });
  }

  /** Strings: min length. Numbers: minimum. */
  min(n: number): Schema<T> {
    const isStr = this.json.type === "string";
    return this.with(isStr ? { minLength: n } : { minimum: n }, (v, k) => {
      const out = this.check(v, k) as any;
      if (isStr ? out.length < n : out < n) throw new Error(`${k} must be ${isStr ? `at least ${n} characters` : `>= ${n}`}`);
      return out;
    });
  }
  /** Strings: max length. Numbers: maximum. */
  max(n: number): Schema<T> {
    const isStr = this.json.type === "string";
    return this.with(isStr ? { maxLength: n } : { maximum: n }, (v, k) => {
      const out = this.check(v, k) as any;
      if (isStr ? out.length > n : out > n) throw new Error(`${k} must be ${isStr ? `at most ${n} characters` : `<= ${n}`}`);
      return out;
    });
  }
  email(): Schema<T> {
    return this.with({}, (v, k) => {
      const out = this.check(v, k) as any;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out)) throw new Error(`${k} must be an email address`);
      return out;
    });
  }
  int(): Schema<T> {
    return this.with({ type: "integer" }, (v, k) => {
      const out = this.check(v, k) as any;
      if (!Number.isInteger(out)) throw new Error(`${k} must be a whole number`);
      return out;
    });
  }
}

const string = () =>
  new Schema<string>({ type: "string" }, (v, k) => {
    if (typeof v !== "string") throw new Error(`${k} must be a string`);
    return v.trim();
  });

const number = () =>
  new Schema<number>({ type: "number" }, (v, k) => {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`${k} must be a number`);
    return n;
  });

const boolean = () =>
  new Schema<boolean>({ type: "boolean" }, (v, k) => {
    if (v === "true") return true;
    if (v === "false") return false;
    if (typeof v !== "boolean") throw new Error(`${k} must be true or false`);
    return v;
  });

const array = <T>(item: Schema<T>) =>
  new Schema<T[]>({ type: "array", items: item.json }, (v, k) => {
    if (!Array.isArray(v)) throw new Error(`${k} must be a list`);
    return v.map((x, i) => item.parse(x, `${k}[${i}]`));
  });

const record = <T>(_key: Schema<string>, value: Schema<T>) =>
  new Schema<Record<string, T>>({ type: "object", additionalProperties: value.json }, (v, k) => {
    if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${k} must be an object`);
    return Object.fromEntries(Object.entries(v as object).map(([a, b]) => [a, value.parse(b, `${k}.${a}`)]));
  });

/** One of fixed values (numbers or strings). */
const oneOf = <const V extends readonly (string | number)[]>(values: V) =>
  new Schema<V[number]>(
    values.every((x) => typeof x === "string")
      ? { type: "string", enum: [...values] }
      : { type: typeof values[0] === "number" && values.every(Number.isInteger) ? "integer" : "number", description: `One of: ${values.join(", ")}` },
    (v, k) => {
    const hit = values.find((x) => x === v || String(x) === String(v));
      if (hit === undefined) throw new Error(`${k} must be one of ${values.join(", ")}`);
      return hit;
    },
  );

export const z = { string, number, boolean, array, record, oneOf };

export type Shape = Record<string, Schema<any>>;
export type Infer<S extends Shape> = { [K in keyof S]: S[K] extends Schema<infer T> ? T : never };

export function objectSchema(shape: Shape) {
  const required = Object.entries(shape)
    .filter(([, s]) => !s.isOptional)
    .map(([k]) => k);
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, s.json])),
    ...(required.length ? { required } : {}),
  };
}

export function parseObject<S extends Shape>(shape: S, input: unknown): Infer<S> {
  if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input)))
    throw new Error("arguments must be an object");
  const obj = (input ?? {}) as Record<string, unknown>;
  const unknownKeys = Object.keys(obj).filter((k) => !(k in shape));
  if (unknownKeys.length) throw new Error(`unknown argument(s): ${unknownKeys.join(", ")}`);
  return Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, s.parse(obj[k], k)])) as Infer<S>;
}
