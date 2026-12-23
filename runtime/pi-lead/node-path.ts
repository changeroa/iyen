/** pi is one compiled program, so inside it process.execPath is pi. start.ts passes on the Node it runs on. */
export const nodePath = (): string => process.env.LEAD_NODE ?? process.execPath;
