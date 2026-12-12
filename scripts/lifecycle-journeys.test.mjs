import test from 'node:test';
import { POSIX } from '../skills/ship-ticket/scripts/engine-test-fixture.mjs';
import { journey } from './lifecycle-journey.mjs';
import { recordings } from './replay/recordings.mjs';

test('presentation handover without authority', { skip: !POSIX }, (t) => journey(t, ['css']));
test('business logic and failure handling: planning challenge cannot authorize work', { skip: !POSIX }, (t) =>
  journey(t, ['logic', 'timeout']),
);
test('mixed change: elevated risk, cycle refusal and missing authority', { skip: !POSIX }, (t) =>
  journey(t, Object.keys(recordings()), true),
);
