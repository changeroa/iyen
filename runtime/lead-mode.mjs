// A shadow lead (DORI_LEAD_MODE=shadow) runs beside the live one on the same events. It may read; every command that
// sends, or that writes a receipt the live dispatcher would act on, refuses. The shadow host also holds no send tokens.
const READS=new Set(['list','read','identity','users','reactions','download','state']);
export function assertLeadMay(command){
 if(process.env.DORI_LEAD_MODE==='shadow'&&!READS.has(command))throw new Error('shadow_lead_is_read_only');
}
