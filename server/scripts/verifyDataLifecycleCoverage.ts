import { readFile } from 'node:fs/promises';
import { assertDataLifecycleCoverage, validateDataLifecycleCoverage } from '../lib/dataLifecycleInventory';

const schema = await readFile(new URL('../../prisma/schema.prisma', import.meta.url), 'utf8');
assertDataLifecycleCoverage(schema);
const result = validateDataLifecycleCoverage(schema);
console.log(`Data lifecycle inventory covers ${result.models}/${result.models} Prisma models exactly once.`);
