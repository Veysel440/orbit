import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Global kullanıcı ve OIDC bağlantısı — RLS yok (migrations/0002_identity.sql, ADR-0002 §1).
 * Tenant verisine erişim `tenant_members` üzerinden; yalnızca @orbit/identity dokunur.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    kind: text('kind').notNull().default('user').$type<'user' | 'service'>(),
    email: text('email'),
    name: text('name').notNull(),
    avatarUrl: text('avatar_url'),
    locale: text('locale'),
    timezone: text('timezone'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_email')
      .on(sql`lower(${t.email})`)
      .where(sql`email IS NOT NULL`),
    check('users_kind_check', sql`${t.kind} IN ('user', 'service')`),
    check('users_email_kind_check', sql`(${t.kind} = 'user') = (${t.email} IS NOT NULL)`),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type UserInsert = typeof users.$inferInsert;

export const userIdentities = pgTable(
  'user_identities',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    email: text('email'),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('user_identities_issuer_subject_key').on(t.issuer, t.subject),
    index('user_identities_by_user').on(t.userId),
  ],
);

export type UserIdentityRow = typeof userIdentities.$inferSelect;
export type UserIdentityInsert = typeof userIdentities.$inferInsert;
