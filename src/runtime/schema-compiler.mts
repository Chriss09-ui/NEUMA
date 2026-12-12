import { Ajv, type Options, type ValidateFunction } from "ajv";

// Ajv's code generator retains schemas even after removeSchema. Each compiler
// belongs to one schema, so the weak entry and its validator can expire together.
export function createSchemaCompiler<T = unknown>(options: Options) {
  const validators = new WeakMap<object, ValidateFunction<T>>();
  return (schema: object): ValidateFunction<T> => {
    let validate = validators.get(schema);
    if (!validate) {
      validate = new Ajv(options).compile<T>(schema);
      validators.set(schema, validate);
    }
    return validate;
  };
}
