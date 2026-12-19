import { describe, expect, it } from 'vitest';

import { InvalidSettingsError, readSettings, settingsSchema } from '../src/index.ts';

const schema = settingsSchema('DATABASE_URL', 'PORT', 'LOG_LEVEL');
const valid = { DATABASE_URL: 'postgres://u:p@localhost:5432/d', PORT: '4100' };

describe('settings (tech spec §4)', () => {
  it('reads only the settings a process asks for', () => {
    expect(readSettings(schema, { ...valid, OTHER: 'x' })).toEqual({
      DATABASE_URL: valid.DATABASE_URL,
      PORT: 4100,
      LOG_LEVEL: 'info',
    });
  });

  it('refuses missing and invalid settings, without showing a value', () => {
    const bad = { DATABASE_URL: 'mysql://root:hunter2@db/x', PORT: '', LOG_LEVEL: 'loud' };
    const read = () => readSettings(schema, bad);
    expect(read).toThrow(InvalidSettingsError);
    expect(read).toThrow(/DATABASE_URL: must be a postgres:\/\/ URL/);
    expect(read).toThrow(/PORT: is required/);
    expect(read).toThrow(/LOG_LEVEL: /);
    expect(read).not.toThrow(/hunter2|loud/);
  });

  it('refuses a setting the process must never hold', () => {
    const read = () =>
      readSettings(
        schema,
        { ...valid, SEAL_PRIVATE_KEY_FILE: '/run/key' },
        {
          forbidden: ['SEAL_PRIVATE_KEY_FILE'],
        },
      );
    expect(read).toThrow(/SEAL_PRIVATE_KEY_FILE: must not be given to this process/);
  });
});
