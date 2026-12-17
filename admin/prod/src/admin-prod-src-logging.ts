import type { FastifyBaseLogger } from 'fastify';

const dependencyCodes=new Set(['08000','08001','08003','08006','08004','08007','08P01',
  '57P01','57P02','57P03','53300','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND','EAI_AGAIN']);
const contentionCodes=new Set(['40001','40P01','55P03','57014']);
const constraintCodes=new Set(['23502','23503','23505','23514','22001','22P02']);
const safeCodes=new Set([...dependencyCodes,...contentionCodes,...constraintCodes,
  'FST_ERR_VALIDATION','FST_ERR_CTP_INVALID_JSON_BODY','FST_ERR_CTP_BODY_TOO_LARGE','FST_ERR_CTP_INVALID_MEDIA_TYPE']);
const levels=['fatal','error','warn','info','debug','trace','silent'] as const;

function ownValue(value:unknown,key:string):unknown {
  if (!value || typeof value!=='object') return undefined;
  try {return Object.getOwnPropertyDescriptor(value,key)?.value;} catch {return undefined;}
}
export function adminDiagnosticCode(error:unknown):string {
  if (ownValue(error,'statusCode') === 429) return 'HTTP_RATE_LIMITED';
  const seen=new Set<unknown>();
  let current=error;
  for (let depth=0;depth<4 && current && typeof current==='object' && !seen.has(current);depth++) {
    seen.add(current);
    const code=ownValue(current,'code');
    if (typeof code==='string' && safeCodes.has(code)) return code;
    current=ownValue(current,'cause');
  }
  return 'unclassified';
}
export function adminErrorCategory(error:unknown):string {
  if (ownValue(error,'statusCode') === 429) return 'rate_limited';
  const seen=new Set<unknown>();
  let current=error;
  for (let depth=0;depth<4 && current && typeof current==='object' && !seen.has(current);depth++) {
    seen.add(current);
    const code=ownValue(current,'code');
    if (typeof code==='string') {
      if (dependencyCodes.has(code)) return 'dependency_unavailable';
      if (contentionCodes.has(code)) return 'database_contention';
      if (constraintCodes.has(code)) return 'database_constraint';
    }
    current=ownValue(current,'cause');
  }
  return 'unexpected_failure';
}
export function serializeAdminError(error:unknown) {
  return {type:'SanitizedError',message:'Guest portal admin operation failed',stack:'',
    reason:adminErrorCategory(error),errorCode:adminDiagnosticCode(error)};
}
export function adminLogLevel(value:string|undefined=process.env.LOG_LEVEL):typeof levels[number] {
  const selected=value?.trim() || 'info';
  if (!(levels as readonly string[]).includes(selected)) throw new Error('Invalid LOG_LEVEL');
  return selected as typeof levels[number];
}
export function adminRequestTargets(params:unknown):Record<string,number> {
  const result:Record<string,number>={};
  for (const key of ['registrationId','tokenId']) {
    const value=ownValue(params,key);
    if (typeof value!=='string' || value.length>10 || !/^[1-9][0-9]*$/.test(value)) continue;
    const id=Number(value);
    if (Number.isSafeInteger(id) && id<=2147483647) result[key]=id;
  }
  return result;
}
export function logAdminFailure(logger:Pick<FastifyBaseLogger,'error'|'debug'>,
  event:string,error:unknown,phase:'http_request'|'idle_connection'|'startup'):void {
  const fields={event:/^[a-z_]{1,80}$/.test(event)?event:'admin_operation_failed',
    component:phase==='idle_connection'?'admin_database':'admin',phase,outcome:'failed',
    reason:adminErrorCategory(error),errorCode:adminDiagnosticCode(error)};
  try {logger.error(fields,'Guest portal admin operation failed');} catch { /* Preserve application behavior. */ }
  try {logger.debug({...fields,event:'admin_failure_diagnostic',sourceEvent:fields.event},
    'Sanitized admin failure diagnostic');} catch { /* Never serialize the original exception. */ }
}
