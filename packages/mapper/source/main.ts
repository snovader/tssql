// The content mapper's process, which TypeScript starts for a project whose
// tsconfig.json lists `{ "package": "@tssql/mapper" }` under contentMappers
import { serve } from './rpc.ts';
import { handlers } from './server.ts';

serve({ ...handlers() });
