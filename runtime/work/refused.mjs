/** A `work` command that was not carried out. `code` is the name docs and callers use. */
export class Refused extends Error {
  constructor(code, detail, more = {}) { super(detail ?? code); Object.assign(this, {code, detail, more}); }
}
