// @tssql/mapper with a transform that throws, for what TypeScript shows of
// "tssql failed on this file"
import { Project } from '../../../../source/project.ts';
import { serve } from '../../../../source/rpc.ts';
import { handlers } from '../../../../source/server.ts';

Project.prototype.transform = () => Promise.reject(new Error('boom'));

serve({ ...handlers() });
