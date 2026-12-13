import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
const file = fileURLToPath(new URL('../docs/openapi.json', import.meta.url));
const api = await SwaggerParser.validate(file);
for (const path of [
  '/api/products/{id}/inventory/movements',
  '/api/reports/inventory-reconciliation',
]) {
  if (!api.paths[path]?.get) throw new Error(`Missing inventory operation GET ${path}`);
}
console.log('OpenAPI 3.0 document is valid');
