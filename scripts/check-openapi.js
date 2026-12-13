import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
await SwaggerParser.validate(fileURLToPath(new URL('../docs/openapi.json', import.meta.url)));
console.log('OpenAPI 3.0 document is valid');
