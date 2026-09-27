import { parseArgs } from 'node:util';

import { ValidationError } from '@orbit/core';

import { createCliContext, fail } from './shared.js';

/**
 * pnpm tenant:create -- --slug acme --name "Acme" --admin-email a@acme.test [--admin-name "Ada"]
 * pnpm tenant:provision -- --slug acme        (authz varsayılanları: 3 yerleşik rol + Default scheme; idempotent — P2'de yaratılmış tenant'lar için)
 *
 * Tenant yaratma HTTP'de yoktur (MVP tek tenant; ADR-0005 karar 10). Admin `invited` olarak eklenir;
 * ilk OIDC/dev-login girişinde aktifleşir.
 */
const { values, positionals } = parseArgs({
  // pnpm/npm `--` ayırıcısını olduğu gibi geçirebilir; option ayrıştırmasını kesmesin
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  allowPositionals: true,
  options: {
    slug: { type: 'string' },
    name: { type: 'string' },
    'admin-email': { type: 'string' },
    'admin-name': { type: 'string' },
  },
});

const command = positionals[0] ?? process.env['ORBIT_TENANT_COMMAND'] ?? 'create';
const ctx = await createCliContext().catch(fail);

try {
  if (command === 'create') {
    if (!values.slug || !values.name || !values['admin-email']) {
      throw new ValidationError(
        'kullanım: tenant:create -- --slug <slug> --name <ad> --admin-email <e-posta> [--admin-name <ad>]',
      );
    }
    const result = await ctx.identity.tenants.create(ctx.db, {
      slug: values.slug,
      name: values.name,
      admin: {
        email: values['admin-email'],
        ...(values['admin-name'] ? { name: values['admin-name'] } : {}),
      },
    });
    console.log(
      `[api] tenant oluşturuldu: ${result.tenant.slug} (${result.tenant.id}); admin ${values['admin-email']} ` +
        `(${result.adminCreated ? 'yeni kullanıcı' : 'mevcut kullanıcı'}, durum: invited — ilk girişte aktifleşir)`,
    );
  } else if (command === 'provision') {
    if (!values.slug) throw new ValidationError('kullanım: tenant:provision -- --slug <slug>');
    const result = await ctx.identity.tenants.provision(ctx.db, values.slug);
    console.log(`[api] provisioning çalıştırıldı: ${values.slug} (${result.tenantId})`);
  } else {
    throw new ValidationError(`bilinmeyen komut: ${command} (create | provision)`);
  }
} catch (error) {
  fail(error);
} finally {
  await ctx.close();
}
