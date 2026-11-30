const fs = require('node:fs/promises');
const { deleteWorkspaceWithFiles } = require('../lib/workspace-delete.ts');
const id = process.argv[2];
const phase = process.argv[3];
if (!id?.startsWith('test-crash-')) throw new Error('Only test fixture workspaces are allowed');
const rename = fs.rename;
const rm = fs.rm;
fs.rename = async (...args) => {
  const result = await rename(...args);
  if (phase === 'before-commit') process.exit(73);
  return result;
};
fs.rm = async (...args) => {
  if (phase === 'after-commit' && String(args[0]).replace(/\\/g, '/').includes('/data/deleted-workspaces/')) process.exit(74);
  return rm(...args);
};
deleteWorkspaceWithFiles(id).then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
