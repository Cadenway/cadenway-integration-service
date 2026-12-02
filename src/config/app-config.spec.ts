import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

import { ConfigError, loadConfig } from '@cadenway/nest-common';
import { describe, expect, it } from 'vitest';

import { appConfigSchema, migrationConfigSchema } from './app-config.js';

describe('appConfigSchema', () => {
  const trustedIssuers: string =
    '{"api-gateway":[{"kty":"OKP","crv":"Ed25519","x":"MVZQc5h6AXxnMpaBTaYw5kI-yWWawl6zp8Srhuf5NK0","kid":"local-placeholder"}]}';
  const complete: Readonly<Record<string, string>> = {
    PORT: '3018',
    DATABASE_URL: 'postgres://integration_app:integration_app@localhost:5432/integration',
    NATS_URL: 'nats://localhost:4222',
    NATS_USER: 'integration',
    NATS_PASSWORD: 'integration',
    INTERNAL_TOKEN_AUDIENCE: 'integration-service',
    INTERNAL_TOKEN_TRUSTED_ISSUERS: trustedIssuers,
  };

  it('reads the variables of the service with the defaults of the kit', () => {
    expect(loadConfig(appConfigSchema, complete)).toEqual({
      NODE_ENV: 'production',
      PORT: 3018,
      LOG_LEVEL: 'info',
      LOG_PRETTY: false,
      DATABASE_URL: 'postgres://integration_app:integration_app@localhost:5432/integration',
      DATABASE_TRANSACTION_MAX_ATTEMPTS: 3,
      NATS_URL: 'nats://localhost:4222',
      NATS_USER: 'integration',
      NATS_PASSWORD: 'integration',
      INTERNAL_TOKEN_AUDIENCE: 'integration-service',
      INTERNAL_TOKEN_ISSUER: 'integration-service',
      GIT_WEBHOOK_RECEIVERS: [],
      GIT_LINK_EVENTS_ENABLED: false,
      GIT_LINK_PURGE_ENABLED: false,
      INTEGRATION_ORGANIZATION_DELETION_ENABLED: false,
      INTERNAL_TOKEN_TRUSTED_ISSUERS: {
        'api-gateway': [
          {
            kty: 'OKP',
            crv: 'Ed25519',
            x: 'MVZQc5h6AXxnMpaBTaYw5kI-yWWawl6zp8Srhuf5NK0',
            kid: 'local-placeholder',
          },
        ],
      },
    });
  });

  it('accepts the committed .env.example as it is', () => {
    const example: NodeJS.Dict<string> = parseEnv(
      readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'),
    );

    expect(() => loadConfig(appConfigSchema, example)).not.toThrow();
    expect(() => loadConfig(migrationConfigSchema, example)).not.toThrow();
  });

  it('requires Task dispatch settings when a receiver is configured', () => {
    const receiver = {
      bindingId: '01938f6e-0000-7000-8000-000000000061',
      organizationId: '01938f6e-0000-7000-8000-000000000062',
      provider: 'github',
      revision: 1,
      signingSecret: 'synthetic-fixture-key'.repeat(2),
    };
    const result = appConfigSchema.safeParse({
      ...complete,
      GIT_WEBHOOK_RECEIVERS: JSON.stringify([receiver]),
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected config validation to fail.');
    expect(result.error.issues.map((issue) => issue.path[0])).toEqual([
      'INTERNAL_TOKEN_PRIVATE_JWK',
      'TASK_SERVICE_URL',
    ]);
  });

  it('requires the organization-service origin and a signing key for the organization deletion', () => {
    const result = appConfigSchema.safeParse({
      ...complete,
      INTEGRATION_ORGANIZATION_DELETION_ENABLED: 'true',
      ORGANIZATION_SERVICE_URL: '',
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected config validation to fail.');
    expect(result.error.issues.map((issue) => issue.path[0])).toEqual([
      'INTERNAL_TOKEN_PRIVATE_JWK',
      'ORGANIZATION_SERVICE_URL',
    ]);

    const privateKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    const enabled = loadConfig(appConfigSchema, {
      ...complete,
      INTEGRATION_ORGANIZATION_DELETION_ENABLED: 'true',
      ORGANIZATION_SERVICE_URL: 'http://organization-service:3012',
      INTERNAL_TOKEN_PRIVATE_JWK: JSON.stringify({ ...privateKey, kid: 'integration-fixture' }),
    });
    expect(enabled).toMatchObject({
      INTEGRATION_ORGANIZATION_DELETION_ENABLED: true,
      ORGANIZATION_SERVICE_URL: 'http://organization-service:3012',
    });
  });

  it('requires distinct signing credentials for separately configured receivers', () => {
    const receiver = {
      bindingId: '01938f6e-0000-7000-8000-000000000061',
      organizationId: '01938f6e-0000-7000-8000-000000000062',
      provider: 'gitlab',
      revision: 1,
      signingSecret: `whsec_${Buffer.alloc(32, 1).toString('base64')}`,
    };
    const otherReceiver = {
      ...receiver,
      bindingId: '01938f6e-0000-7000-8000-000000000063',
      organizationId: '01938f6e-0000-7000-8000-000000000064',
    };
    const privateKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    const dispatchConfig = {
      ...complete,
      INTERNAL_TOKEN_PRIVATE_JWK: JSON.stringify({ ...privateKey, kid: 'integration-fixture' }),
      TASK_SERVICE_URL: 'http://task-service:3013',
    };

    const loadReceivers = (second: typeof otherReceiver) =>
      loadConfig(appConfigSchema, {
        ...dispatchConfig,
        GIT_WEBHOOK_RECEIVERS: JSON.stringify([receiver, second]),
      });
    expect(() => loadReceivers(otherReceiver)).toThrow(
      /GIT_WEBHOOK_RECEIVERS: Receiver signing credentials must be distinct\./u,
    );
    expect(() => loadReceivers(otherReceiver)).not.toThrow(receiver.signingSecret);
    expect(
      loadReceivers({
        ...otherReceiver,
        signingSecret: `whsec_${Buffer.alloc(32, 2).toString('base64')}`,
      }).GIT_WEBHOOK_RECEIVERS,
    ).toHaveLength(2);
  });

  it('refuses to start without the database, the broker, the audience or the trusted issuers', () => {
    expect(() => loadConfig(appConfigSchema, { PORT: '3018' })).toThrow(ConfigError);
    try {
      loadConfig(appConfigSchema, { PORT: '3018' });
    } catch (error) {
      const issues: readonly string[] = (error as ConfigError).issues;
      expect(issues.map((issue) => issue.split(':')[0])).toEqual(
        expect.arrayContaining([
          'DATABASE_URL',
          'NATS_URL',
          'INTERNAL_TOKEN_AUDIENCE',
          'INTERNAL_TOKEN_TRUSTED_ISSUERS',
        ]),
      );
    }
  });

  it('refuses a database URL that is not PostgreSQL, without printing it', () => {
    const secret: string = 'mysql://integration_app:s3cret@localhost/integration';

    expect(() => loadConfig(appConfigSchema, { ...complete, DATABASE_URL: secret })).toThrow(
      /DATABASE_URL/u,
    );
    expect(() => loadConfig(appConfigSchema, { ...complete, DATABASE_URL: secret })).not.toThrow(
      /s3cret/u,
    );
  });

  it('refuses a broker URL that is not NATS, without printing it', () => {
    const secret: string = 'http://integration:s3cret@localhost:4222';

    expect(() => loadConfig(appConfigSchema, { ...complete, NATS_URL: secret })).toThrow(
      /NATS_URL/u,
    );
    expect(() => loadConfig(appConfigSchema, { ...complete, NATS_URL: secret })).not.toThrow(
      /s3cret/u,
    );
  });

  it('refuses a private key listed as a verification key', () => {
    const withPrivateKey: string = trustedIssuers.replace('"kid"', `"d":"${'A'.repeat(43)}","kid"`);

    expect(() =>
      loadConfig(appConfigSchema, { ...complete, INTERNAL_TOKEN_TRUSTED_ISSUERS: withPrivateKey }),
    ).toThrow(/INTERNAL_TOKEN_TRUSTED_ISSUERS/u);
  });

  it('does not read the migrator URL: the running service never needs it', () => {
    expect(loadConfig(appConfigSchema, complete)).not.toHaveProperty('MIGRATION_DATABASE_URL');
  });
});

describe('migrationConfigSchema', () => {
  it('reads the URL of the migrator role', () => {
    expect(
      loadConfig(migrationConfigSchema, {
        MIGRATION_DATABASE_URL:
          'postgres://integration_migrator:integration_migrator@localhost:5432/integration',
      }),
    ).toEqual({
      MIGRATION_DATABASE_URL:
        'postgres://integration_migrator:integration_migrator@localhost:5432/integration',
    });
  });

  it('names MIGRATION_DATABASE_URL when it is missing', () => {
    expect(() =>
      loadConfig(migrationConfigSchema, {
        DATABASE_URL: 'postgres://integration_app:integration_app@localhost:5432/integration',
      }),
    ).toThrow(/MIGRATION_DATABASE_URL: required, not set/u);
  });

  it('names MIGRATION_DATABASE_URL when it is not a PostgreSQL URL, without printing it', () => {
    const secret: string = 'mysql://integration_migrator:s3cret@localhost/integration';

    expect(() => loadConfig(migrationConfigSchema, { MIGRATION_DATABASE_URL: secret })).toThrow(
      /MIGRATION_DATABASE_URL: Expected the postgres:\/\/ URL of the migrator role/u,
    );
    expect(() => loadConfig(migrationConfigSchema, { MIGRATION_DATABASE_URL: secret })).not.toThrow(
      /s3cret/u,
    );
  });
});
