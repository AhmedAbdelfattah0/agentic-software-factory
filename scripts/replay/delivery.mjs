import test from 'node:test';
import { POSIX } from '../../skills/ship-ticket/scripts/engine-test-fixture.mjs';
import { journey } from '../lifecycle-journey.mjs';

test('checkpoint: manual CSS delivery', { skip: !POSIX }, (t) => journey(t, ['css'], false, true));
test('checkpoint: automatic CSS delivery', { skip: !POSIX }, (t) => journey(t, ['css'], true, true));

test('checkpoint: interrupted CSS and stopped runtime transfer', { skip: !POSIX }, (t) => journey(t, ['css'], false, 'transfer'));
test('checkpoint: review repair and manual CSS handover', { skip: !POSIX }, (t) => journey(t, ['css'], false, 'repair'));
test('checkpoint: failed CSS proof and corrected handover', { skip: !POSIX }, (t) => journey(t, ['css'], false, 'proof'));
test('checkpoint: failed correction before runtime handover', { skip: !POSIX }, (t) => journey(t, ['css'], false, 'reopen'));
