import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import express, { Request, Response } from 'express';
import mongoose from 'mongoose';
import { createExpressApp } from '../server/app.js';
import { isDBConfigured, normalizeMongoUri } from '../server/db.js';
import {
  asyncHandler,
  createAsyncRouter,
  hasUnsafeNoSqlKey,
  signSessionToken,
} from '../server/middleware/auth.js';
import {
  AdminActivity,
  Article,
  Coupon,
  Course,
  CourseReview,
  Enrolment,
  Lead,
  Lesson,
  PasswordResetToken,
  Payment,
  Product,
  SupportTicket,
  User,
} from '../server/models.js';
import adminRouter from '../server/routes/admin.js';
import { buildCourseJsonLd, renderSeoInjectedHtml } from '../server/routes/seo.js';
import {
  needsServerImageResolution,
  normalizeImageUrl,
  parseImgurUrl,
} from '../server/shared/media.js';
import {
  countWordsFromRichContent,
  estimateReadingTimeMinutes,
  extractPlainText,
  isHtmlContent,
  plainTextToHtml,
} from '../server/shared/richText.js';
import {
  articlePatchSchema,
  couponPatchSchema,
  coursePatchSchema,
  courseWriteSchema,
  lessonPatchSchema,
  modulePatchSchema,
  productPatchSchema,
  productWriteSchema,
  servicePatchSchema,
  testimonialPatchSchema,
  workShowcasePatchSchema,
} from '../server/shared/validation.js';
import { buildValidActiveEnrolmentPipeline } from '../server/utils/enrolments.js';
import {
  assertPublicSafeUrl,
  isPrivateOrReservedIp,
} from '../server/utils/imageResolver.js';
import { sanitizeRichHtml } from '../server/utils/sanitizeRichHtml.js';

type QueryCastable = {
  cast(model: unknown): void;
  getFilter(): Record<string, unknown>;
};

function sanitizeAndCast(model: mongoose.Model<any>, filter: Record<string, unknown>) {
  mongoose.set('sanitizeFilter', true);
  const sanitized = mongoose.sanitizeFilter({ ...filter });
  const query = model.find(sanitized) as unknown as QueryCastable;
  query.cast(model);
  return query.getFilter();
}

describe('Mongoose sanitizeFilter + mongoose.trusted regression suite', () => {
  before(() => {
    mongoose.set('sanitizeFilter', true);
  });

  test('reproduces original CastError when developer $in operators are untrusted', () => {
    assert.throws(
      () => sanitizeAndCast(User, { role: { $in: ['admin', 'super_admin'] } }),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'CastError' &&
        err.message.includes('Cast to string failed') &&
        err.message.includes('role')
    );

    assert.throws(
      () => sanitizeAndCast(SupportTicket, { status: { $in: ['Open', 'In Progress'] } }),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'CastError' &&
        err.message.includes('Cast to string failed') &&
        err.message.includes('status')
    );
  });

  test('allows developer-controlled $in queries when wrapped with mongoose.trusted()', () => {
    const adminFilter = sanitizeAndCast(User, {
      role: mongoose.trusted({ $in: ['admin', 'super_admin'] }),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(adminFilter)), {
      role: { $in: ['admin', 'super_admin'] },
    });

    const ticketFilter = sanitizeAndCast(SupportTicket, {
      status: mongoose.trusted({ $in: ['Open', 'In Progress'] }),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(ticketFilter)), {
      status: { $in: ['Open', 'In Progress'] },
    });
  });

  test('allows all remaining repaired operator queries across auth, payments, leads, articles, coupons', () => {
    const emailCandidates = ['admin@nexaflow.test', 'backup@nexaflow.test'];
    const targetId = new mongoose.Types.ObjectId();

    // Admin / Auth $or with $in + $ne
    const emailConflictFilter = sanitizeAndCast(User, {
      _id: mongoose.trusted({ $ne: targetId }),
      $or: [
        { email: mongoose.trusted({ $in: emailCandidates }) },
        { secondaryEmails: mongoose.trusted({ $in: emailCandidates }) },
      ],
    });
    assert.ok(Array.isArray(emailConflictFilter.$or));

    // Password reset expiry check ($gt)
    const expiryFilter = sanitizeAndCast(PasswordResetToken, {
      tokenHash: 'abc123',
      usedAt: null,
      expiresAt: mongoose.trusted({ $gt: new Date() }),
    });
    assert.ok((expiryFilter.expiresAt as Record<string, unknown>).$gt instanceof Date);

    // Payment verification guard ($nin, $ne)
    const paymentGuardFilter = sanitizeAndCast(Payment, {
      _id: targetId,
      status: mongoose.trusted({ $nin: ['success', 'refunded'] }),
      processedEvents: mongoose.trusted({ $ne: 'verify:NF-PAY-123' }),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(paymentGuardFilter.status)), {
      $nin: ['success', 'refunded'],
    });
    assert.deepEqual(JSON.parse(JSON.stringify(paymentGuardFilter.processedEvents)), {
      $ne: 'verify:NF-PAY-123',
    });

    // Coupon bounded redemption ($lte + $expr)
    const couponFilter = sanitizeAndCast(Coupon, {
      code: 'LAUNCH25',
      $or: [
        { maxUses: mongoose.trusted({ $lte: 0 }) },
        { $expr: mongoose.trusted({ $lt: ['$usedCount', '$maxUses'] }) },
      ],
    });
    assert.ok(Array.isArray(couponFilter.$or));

    // Leads date range & export ($gte/$lte, $in)
    const from = new Date('2025-01-01T00:00:00.000Z');
    const to = new Date('2025-12-31T23:59:59.999Z');
    const leadsDateFilter = sanitizeAndCast(Lead, {
      createdAt: mongoose.trusted({ $gte: from, $lte: to }),
    });
    assert.ok((leadsDateFilter.createdAt as Record<string, unknown>).$gte instanceof Date);
    assert.ok((leadsDateFilter.createdAt as Record<string, unknown>).$lte instanceof Date);

    const leadsExportFilter = sanitizeAndCast(Lead, {
      _id: mongoose.trusted({ $in: [targetId.toString()] }),
    });
    assert.ok(Array.isArray((leadsExportFilter._id as Record<string, unknown>).$in));

    // Related articles ($ne)
    const relatedArticleFilter = sanitizeAndCast(Article, {
      status: 'published',
      _id: mongoose.trusted({ $ne: targetId }),
      category: 'Engineering',
    });
    assert.ok((relatedArticleFilter._id as Record<string, unknown>).$ne);
  });

  test('still neutralizes untrusted / user-supplied NoSQL operator injection payloads', () => {
    assert.throws(
      () => sanitizeAndCast(User, { email: { $ne: null } }),
      (err: unknown) => err instanceof Error && err.name === 'CastError'
    );

    assert.throws(
      () => sanitizeAndCast(User, { role: { $gt: '' } }),
      (err: unknown) => err instanceof Error && err.name === 'CastError'
    );

    assert.equal(hasUnsafeNoSqlKey({ email: { $ne: null } }), true);
    assert.equal(hasUnsafeNoSqlKey({ 'profile.role': 'admin' }), true);
    assert.equal(hasUnsafeNoSqlKey({ email: 'learner@example.com' }), false);
  });
});

describe('MongoDB URI normalization and configuration helpers', () => {
  test('encodes special characters in MongoDB credentials cleanly', () => {
    const uri = normalizeMongoUri(
      '"mongodb+srv://admin:p@ss#word!@cluster0.abcde.mongodb.net/nexaflow?retryWrites=true&w=majority"'
    );
    assert.equal(
      uri,
      'mongodb+srv://admin:p%40ss%23word!@cluster0.abcde.mongodb.net/nexaflow?retryWrites=true&w=majority'
    );
  });

  test('detects placeholder MONGODB_URI values as unconfigured', () => {
    const prevUri = process.env.MONGODB_URI;
    try {
      process.env.MONGODB_URI = 'mongodb+srv://<username>:<password>@<cluster>.mongodb.net/app';
      assert.equal(isDBConfigured(), false);
      process.env.MONGODB_URI = '';
      assert.equal(isDBConfigured(), false);
    } finally {
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
    }
  });
});

describe('Express 4 async safety and API endpoint regression checks', () => {
  let server: http.Server;
  let baseUrl: string;
  let prevJwtSecret: string | undefined;

  before(async () => {
    prevJwtSecret = process.env.JWT_SECRET;
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16) {
      process.env.JWT_SECRET = 'test-regression-secret-key-minimum-32-chars';
    }

    const app = createExpressApp();

    // Verify standalone Express 4 router wrapped with createAsyncRouter forwards async rejections instead of hanging
    const asyncProofApp = express();
    const proofRouter = createAsyncRouter();
    proofRouter.get('/async-throw', async () => {
      throw new Error('Unhandled promise test');
    });
    proofRouter.get(
      '/handler-throw',
      asyncHandler(async () => {
        throw new Error('Unhandled handler test');
      })
    );
    asyncProofApp.use('/api', proofRouter);
    asyncProofApp.use(
      (err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Error' });
      }
    );
    await new Promise<void>((resolve, reject) => {
      const proofSrv = asyncProofApp.listen(0, '127.0.0.1', () => {
        const addr = proofSrv.address() as { port: number };
        Promise.all([
          fetch(`http://127.0.0.1:${addr.port}/api/async-throw`).then(async (r) => {
            assert.equal(r.status, 500);
            const body = (await r.json()) as { error?: string };
            assert.equal(body.error, 'Unhandled promise test');
          }),
          fetch(`http://127.0.0.1:${addr.port}/api/handler-throw`).then(async (r) => {
            assert.equal(r.status, 500);
            const body = (await r.json()) as { error?: string };
            assert.equal(body.error, 'Unhandled handler test');
          }),
        ])
          .then(() => {
            proofSrv.close();
            resolve();
          })
          .catch((e) => {
            proofSrv.close();
            reject(e);
          });
      });
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  test('blocks NoSQL operator injection in JSON body and query strings with HTTP 400', async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: { $ne: '' }, password: 'password123' }),
    });
    assert.equal(loginRes.status, 400);
    const loginBody = (await loginRes.json()) as { error?: string };
    assert.match(String(loginBody.error), /Invalid characters|query operators/i);

    const queryRes = await fetch(`${baseUrl}/api/admin/leads?status[$ne]=New`);
    assert.equal(queryRes.status, 400);
  });

  test('protects /api/admin/overview cleanly (401 when DB ready, 503 when DB unconfigured)', async () => {
    const res = await fetch(`${baseUrl}/api/admin/overview`);
    if (isDBConfigured()) {
      assert.equal(res.status, 401);
      const body = (await res.json()) as { error?: string };
      assert.match(String(body.error), /Authentication required/i);
    } else {
      assert.equal(res.status, 503);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, 'DB_NOT_CONFIGURED');
    }
  });

  test('handles /api/admin/setup-status gracefully without hanging when MONGODB_URI is unconfigured', async () => {
    const prevUri = process.env.MONGODB_URI;
    try {
      process.env.MONGODB_URI = '';
      const res = await fetch(`${baseUrl}/api/admin/setup-status`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.dbConfigured, false);
      assert.equal(body.dbConnected, false);
      assert.equal(body.dbErrorCode, 'NOT_CONFIGURED');
      assert.equal(body.adminExists, false);
      assert.equal('MONGODB_URI' in body, false);
    } finally {
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
    }
  });

  test('enforces RBAC on non-admin learner token', async () => {
    const learnerToken = signSessionToken({
      id: new mongoose.Types.ObjectId().toString(),
      email: 'learner@example.com',
      name: 'Test Learner',
      role: 'learner',
    });

    const prevUri = process.env.MONGODB_URI;
    try {
      process.env.MONGODB_URI = '';
      const res = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { Authorization: `Bearer ${learnerToken}` },
      });
      assert.equal(res.status, 503);
    } finally {
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
    }
  });

  test('blocks SSRF targets on /api/public/image-proxy with HTTP 400', async () => {
    const ssrfTargets = [
      'http://127.0.0.1/secret.png',
      'http://169.254.169.254/latest/meta-data',
      'http://localhost:3000/og-image.png',
      'http://[::1]/secret.png',
      'file:///etc/passwd',
    ];
    for (const target of ssrfTargets) {
      const res = await fetch(
        `${baseUrl}/api/public/image-proxy?url=${encodeURIComponent(target)}`
      );
      assert.equal(res.status, 400, `Expected HTTP 400 for SSRF target ${target}`);
    }
  });

  test('serves image-enabled sitemap.xml, robots.txt, and BreadcrumbList metadata cleanly', async () => {
    const [sitemapRes, xslRes, robotsRes, metaRes, coursesAliasRes] = await Promise.all([
      fetch(`${baseUrl}/sitemap.xml`),
      fetch(`${baseUrl}/sitemap.xsl`),
      fetch(`${baseUrl}/robots.txt`),
      fetch(`${baseUrl}/api/seo/metadata?path=/learn`),
      fetch(`${baseUrl}/api/seo/metadata?path=/courses`),
    ]);

    assert.equal(sitemapRes.status, 200);
    const sitemapXml = await sitemapRes.text();
    assert.match(sitemapXml, /xmlns:image="http:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1"/);
    assert.match(sitemapXml, /<changefreq>daily<\/changefreq>/);
    assert.match(sitemapXml, /<image:loc>/);

    assert.equal(xslRes.status, 200);
    const xslBody = await xslRes.text();
    assert.match(xslBody, /<xsl:stylesheet/);

    assert.equal(robotsRes.status, 200);
    const robotsTxt = await robotsRes.text();
    assert.match(robotsTxt, /Allow: \/api\/public\/image-proxy/);
    assert.match(robotsTxt, /Sitemap: https?:\/\/.*\/sitemap\.xml/);

    assert.equal(metaRes.status, 200);
    const metaJson = (await metaRes.json()) as {
      ok?: boolean;
      meta?: { robots?: string; structuredData?: unknown };
    };
    assert.equal(metaJson.ok, true);
    assert.match(String(metaJson.meta?.robots), /max-image-preview:large/);
    assert.ok(Array.isArray(metaJson.meta?.structuredData));
    const types = (metaJson.meta?.structuredData as Array<{ '@type'?: string }>).map(
      (s) => s['@type']
    );
    assert.ok(types.includes('CollectionPage'));
    assert.ok(types.includes('BreadcrumbList'));

    assert.equal(coursesAliasRes.status, 200);
    const coursesAliasJson = (await coursesAliasRes.json()) as {
      ok?: boolean;
      path?: string;
      meta?: { canonicalUrl?: string };
    };
    assert.equal(coursesAliasJson.ok, true);
    assert.equal(coursesAliasJson.path, '/learn');
    assert.match(String(coursesAliasJson.meta?.canonicalUrl), /\/learn$/);
  });

  test('protects /api/admin/media/config and /api/admin/media/upload against unauthenticated requests', async () => {
    const [cfgRes, uploadRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/media/config`),
      fetch(`${baseUrl}/api/admin/media/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }),
      }),
    ]);

    if (isDBConfigured()) {
      assert.equal(cfgRes.status, 401);
      assert.equal(uploadRes.status, 401);
    } else {
      assert.equal(cfgRes.status, 503);
      assert.equal(uploadRes.status, 503);
    }
  });
});

describe('External/Imgur image normalization, SSRF guards & SSR SEO injection', () => {
  test('normalizes Imgur, Google Drive, and Dropbox URLs accurately', () => {
    assert.equal(normalizeImageUrl('https://imgur.com/aBcDe12'), 'https://i.imgur.com/aBcDe12.jpg');
    assert.equal(normalizeImageUrl('http://m.imgur.com/xYz7890'), 'https://i.imgur.com/xYz7890.jpg');
    assert.equal(normalizeImageUrl('http://i.imgur.com/xYz7890.png'), 'https://i.imgur.com/xYz7890.png');
    assert.equal(normalizeImageUrl('https://i.imgur.com/qRs4567.gifv'), 'https://i.imgur.com/qRs4567.gif');

    const albumParsed = parseImgurUrl('https://imgur.com/a/kLm9988');
    assert.equal(albumParsed.isImgur, true);
    assert.equal(albumParsed.kind, 'album');
    assert.equal(needsServerImageResolution('https://imgur.com/a/kLm9988'), true);
    assert.equal(needsServerImageResolution('https://imgur.com/gallery/sample-gH4411'), true);
    assert.equal(needsServerImageResolution('https://i.imgur.com/aBcDe12.jpg'), false);

    assert.equal(
      normalizeImageUrl('https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing'),
      'https://drive.google.com/uc?export=view&id=1AbCdEfGhIjK'
    );
    assert.equal(
      normalizeImageUrl('https://www.dropbox.com/s/abc123/cover.png?dl=0'),
      'https://www.dropbox.com/s/abc123/cover.png?raw=1'
    );
  });

  test('rejects private/reserved IPs and unsafe URL schemes in SSRF validator', async () => {
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('172.16.5.4'), true);
    assert.equal(isPrivateOrReservedIp('192.168.1.1'), true);
    assert.equal(isPrivateOrReservedIp('::1'), true);
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);

    await assert.rejects(() => assertPublicSafeUrl('http://127.0.0.1/a.png'));
    await assert.rejects(() => assertPublicSafeUrl('https://user:pass@imgur.com/a.png'));
    await assert.rejects(() => assertPublicSafeUrl('https://imgur.com:8443/a.png'));
  });

  test('injects route-specific meta tags, canonical link, JSON-LD, and crawlable links into SSR HTML', async () => {
    const ssrApp = express();
    ssrApp.get('*', (req, res) => {
      void renderSeoInjectedHtml(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const srv = ssrApp.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as { port: number };
        fetch(`http://127.0.0.1:${addr.port}/products/gridmind-ai`)
          .then(async (r) => {
            assert.equal(r.status, 200);
            const html = await r.text();
            assert.match(html, /<title>GridMind AI/i);
            assert.match(html, /<meta property="og:title" content="GridMind AI/i);
            assert.match(html, /<link rel="canonical" href="https?:\/\/[^"]+\/products\/gridmind-ai"/);
            assert.match(html, /<script id="nf-jsonld" type="application\/ld\+json">/);
            assert.match(html, /"SoftwareApplication"/);
            assert.match(html, /"BreadcrumbList"/);
            assert.match(html, /data-ssr-seo="true"/);
            assert.match(html, /href="\/learn"/);
          })
          .then(() => {
            srv.close();
            resolve();
          })
          .catch((e) => {
            srv.close();
            reject(e);
          });
      });
    });
  });
});

describe('Strict active enrolment counting & per-course ratings toggle', () => {
  test('buildValidActiveEnrolmentPipeline enforces active status and existing User + Course documents', () => {
    const pipeline = buildValidActiveEnrolmentPipeline();
    assert.deepEqual(pipeline[0], { $match: { status: 'active' } });

    const userLookup = pipeline.find(
      (s) => '$lookup' in s && (s.$lookup as { from?: string }).from === User.collection.name
    );
    const courseLookup = pipeline.find(
      (s) => '$lookup' in s && (s.$lookup as { from?: string }).from === Course.collection.name
    );
    assert.ok(userLookup, 'Pipeline should join against User collection');
    assert.ok(courseLookup, 'Pipeline should join against Course collection');

    const unwindPaths = pipeline
      .filter((s) => '$unwind' in s)
      .map((s) => (s as { $unwind: string }).$unwind);
    assert.deepEqual(unwindPaths, ['$_user', '$_course']);
  });

  test('coursePatchSchema preserves omitted fields (like published) when toggling ratingsEnabled', () => {
    const createParsed = courseWriteSchema.parse({
      title: 'Production AI Architecture',
      shortDescription: 'Learn to architect and deploy scalable enterprise systems.',
      price: 250,
      currency: 'GHS',
    });
    assert.equal(createParsed.ratingsEnabled, true);
    assert.equal(createParsed.published, false);

    const disablePatch = coursePatchSchema.safeParse({ ratingsEnabled: false });
    assert.equal(disablePatch.success, true);
    if (disablePatch.success) {
      assert.deepEqual(disablePatch.data, { ratingsEnabled: false });
      assert.equal('published' in disablePatch.data, false);
      assert.equal('fullDescription' in disablePatch.data, false);
      assert.equal('coverImage' in disablePatch.data, false);
      assert.equal('objectives' in disablePatch.data, false);
      assert.equal('outcomes' in disablePatch.data, false);
    }

    const publishPatch = coursePatchSchema.safeParse({ published: true });
    assert.equal(publishPatch.success, true);
    if (publishPatch.success) {
      assert.deepEqual(publishPatch.data, { published: true });
      assert.equal('ratingsEnabled' in publishPatch.data, false);
    }

    const invalidPatch = coursePatchSchema.safeParse({ ratingsEnabled: 'off' });
    assert.equal(invalidPatch.success, false);

    // Ensure all other admin patch schemas omit defaulted fields on single-field updates
    assert.deepEqual(modulePatchSchema.parse({ title: 'Week 2' }), { title: 'Week 2' });
    assert.deepEqual(lessonPatchSchema.parse({ published: false }), { published: false });
    assert.deepEqual(productPatchSchema.parse({ published: false }), { published: false });
    assert.deepEqual(servicePatchSchema.parse({ published: false }), { published: false });
    assert.deepEqual(articlePatchSchema.parse({ status: 'published' }), { status: 'published' });
    assert.deepEqual(workShowcasePatchSchema.parse({ featured: false }), { featured: false });
    assert.deepEqual(testimonialPatchSchema.parse({ published: false }), { published: false });
    assert.deepEqual(couponPatchSchema.parse({ active: false }), { active: false });
  });

  test('PATCH /courses/:id strictly updates rating flag without modifying published', async () => {
    const patchLayer = (
      adminRouter as unknown as {
        stack: Array<{
          route?: {
            path?: string;
            methods?: Record<string, boolean>;
            stack?: Array<{ handle: (req: Request, res: Response, next: (err?: unknown) => void) => unknown }>;
          };
        }>;
      }
    ).stack.find((l) => l.route?.path === '/courses/:id' && l.route?.methods?.patch);
    assert.ok(patchLayer?.route?.stack?.[0]?.handle, 'PATCH /courses/:id handler should exist');
    const handler = patchLayer.route.stack[0].handle;

    const courseId = new mongoose.Types.ObjectId().toString();
    const recordedUpdates: Array<Record<string, unknown>> = [];

    const origFindByIdAndUpdate = Course.findByIdAndUpdate;
    const origActivityCreate = AdminActivity.create;
    (Course as unknown as Record<string, unknown>).findByIdAndUpdate = async (
      _id: string,
      updateDoc: { $set: Record<string, unknown> }
    ) => {
      recordedUpdates.push(updateDoc.$set);
      return {
        _id: courseId,
        title: 'Production AI Architecture',
        published: true,
        ratingsEnabled: updateDoc.$set.ratingsEnabled ?? true,
      };
    };
    (AdminActivity as unknown as Record<string, unknown>).create = async () => ({});

    const invokePatch = (body: Record<string, unknown>) =>
      new Promise<{ statusCode: number; payload: Record<string, unknown> }>((resolve, reject) => {
        let statusCode = 200;
        const req = {
          params: { id: courseId },
          body,
          user: { id: new mongoose.Types.ObjectId().toString(), email: 'admin@nexaflow.test' },
        } as unknown as Request;
        const res = {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(data: Record<string, unknown>) {
            resolve({ statusCode, payload: data });
            return this;
          },
        } as unknown as Response;
        handler(req, res, (err) => {
          if (err) reject(err);
        });
      });

    try {
      const r1 = await invokePatch({ ratingsEnabled: false });
      assert.equal(r1.statusCode, 200);
      assert.deepEqual(recordedUpdates[0], { ratingsEnabled: false });
      assert.equal('published' in recordedUpdates[0], false);
      assert.equal((r1.payload.course as { published?: boolean }).published, true);

      const r2 = await invokePatch({ allowRatings: false });
      assert.equal(r2.statusCode, 200);
      assert.deepEqual(recordedUpdates[1], { ratingsEnabled: false });
      assert.equal('published' in recordedUpdates[1], false);
      assert.equal((r2.payload.course as { published?: boolean }).published, true);

      const r3 = await invokePatch({});
      assert.equal(r3.statusCode, 400);
      assert.equal(recordedUpdates.length, 2);
    } finally {
      (Course as unknown as Record<string, unknown>).findByIdAndUpdate = origFindByIdAndUpdate;
      (AdminActivity as unknown as Record<string, unknown>).create = origActivityCreate;
    }
  });

  test('buildCourseJsonLd omits aggregateRating and review when ratingsEnabled is false', () => {
    const stats = { moduleCount: 4, lessonCount: 16, averageRating: 4.9, reviewCount: 12 };
    const reviews = [{ authorName: 'Ama Mensah', rating: 5, title: 'Great', comment: 'Very practical!' }];

    const enabledJsonLd = buildCourseJsonLd({
      course: { title: 'AI Systems', price: 300, currency: 'GHS', ratingsEnabled: true },
      baseUrl: 'https://nexaflow.test',
      canonicalUrl: 'https://nexaflow.test/learn/ai-systems',
      siteName: 'NexaFlow',
      description: 'Hands-on AI course.',
      ogImage: 'https://nexaflow.test/og-image.png',
      stats,
      reviews,
    });
    assert.ok(enabledJsonLd.aggregateRating);
    assert.ok(Array.isArray(enabledJsonLd.review));

    const disabledJsonLd = buildCourseJsonLd({
      course: { title: 'AI Systems', price: 300, currency: 'GHS', ratingsEnabled: false },
      baseUrl: 'https://nexaflow.test',
      canonicalUrl: 'https://nexaflow.test/learn/ai-systems',
      siteName: 'NexaFlow',
      description: 'Hands-on AI course.',
      ogImage: 'https://nexaflow.test/og-image.png',
      stats,
      reviews,
    });
    assert.equal('aggregateRating' in disabledJsonLd, false);
    assert.equal('review' in disabledJsonLd, false);
  });

  test('productWriteSchema, productPatchSchema, and PATCH /products/:id support SEO fields without side effects', async () => {
    const longFocusKeywords = Array.from({ length: 20 }, (_, i) => `enterprise ai keyword ${i + 1}`).join(', ');
    assert.ok(longFocusKeywords.length > 400);

    const created = productWriteSchema.parse({
      name: 'GridMind AI Platform',
      shortDescription: 'Automated business analytics and intelligent workflow orchestration.',
      seoTitle: 'GridMind AI | Workflow Automation Platform',
      seoDescription: 'Automate enterprise operations with GridMind AI. Explore the live platform today.',
      focusKeyword: longFocusKeywords,
      ogImage: 'https://i.imgur.com/abc1234.jpg',
      canonicalUrl: '/products/gridmind-ai',
      noIndex: false,
    });
    assert.equal(created.seoTitle, 'GridMind AI | Workflow Automation Platform');
    assert.equal(created.focusKeyword, longFocusKeywords);
    assert.equal(created.noIndex, false);
    assert.equal(created.liveLinkLabel, 'Open Website');

    const appProduct = productWriteSchema.parse({
      name: 'FlowPulse App',
      shortDescription: 'Production SaaS control plane for automated ops.',
      liveLinkLabel: 'Open App',
    });
    assert.equal(appProduct.liveLinkLabel, 'Open App');

    const seoOnlyPatch = productPatchSchema.safeParse({
      seoTitle: 'GridMind AI Enterprise Suite',
      focusKeyword: 'enterprise AI analytics',
    });
    assert.equal(seoOnlyPatch.success, true);
    if (seoOnlyPatch.success) {
      assert.deepEqual(seoOnlyPatch.data, {
        seoTitle: 'GridMind AI Enterprise Suite',
        focusKeyword: 'enterprise AI analytics',
      });
      assert.equal('published' in seoOnlyPatch.data, false);
      assert.equal('liveLinkLabel' in seoOnlyPatch.data, false);
    }

    const postLayer = (
      adminRouter as unknown as {
        stack: Array<{
          route?: {
            path?: string;
            methods?: Record<string, boolean>;
            stack?: Array<{ handle: (req: Request, res: Response, next: (err?: unknown) => void) => unknown }>;
          };
        }>;
      }
    ).stack.find((l) => l.route?.path === '/products' && l.route?.methods?.post);
    assert.ok(postLayer?.route?.stack?.[0]?.handle, 'POST /products handler should exist');
    const postHandler = postLayer.route.stack[0].handle;

    const patchLayer = (
      adminRouter as unknown as {
        stack: Array<{
          route?: {
            path?: string;
            methods?: Record<string, boolean>;
            stack?: Array<{ handle: (req: Request, res: Response, next: (err?: unknown) => void) => unknown }>;
          };
        }>;
      }
    ).stack.find((l) => l.route?.path === '/products/:id' && l.route?.methods?.patch);
    assert.ok(patchLayer?.route?.stack?.[0]?.handle, 'PATCH /products/:id handler should exist');
    const handler = patchLayer.route.stack[0].handle;

    const productId = new mongoose.Types.ObjectId().toString();
    const recordedCreates: Array<Record<string, unknown>> = [];
    const recordedUpdates: Array<Record<string, unknown>> = [];
    const origFindOne = Product.findOne;
    const origCreate = Product.create;
    const origFindByIdAndUpdate = Product.findByIdAndUpdate;
    const origActivityCreate = AdminActivity.create;
    (Product as unknown as Record<string, unknown>).findOne = () => ({
      lean: async () => null,
    });
    (Product as unknown as Record<string, unknown>).create = async (doc: Record<string, unknown>) => {
      recordedCreates.push(doc);
      return { _id: productId, ...doc };
    };
    (Product as unknown as Record<string, unknown>).findByIdAndUpdate = async (
      _id: string,
      updateDoc: { $set: Record<string, unknown> }
    ) => {
      recordedUpdates.push(updateDoc.$set);
      return { _id: productId, name: 'GridMind AI', published: true, ...updateDoc.$set };
    };
    (AdminActivity as unknown as Record<string, unknown>).create = async () => ({});

    const invokeRoute = (
      routeHandler: (req: Request, res: Response, next: (err?: unknown) => void) => unknown,
      body: Record<string, unknown>,
      params: Record<string, string> = {}
    ) =>
      new Promise<{ statusCode: number; payload: Record<string, unknown> }>((resolve, reject) => {
        let statusCode = 200;
        const req = {
          params,
          body,
          user: { id: new mongoose.Types.ObjectId().toString(), email: 'admin@nexaflow.test' },
        } as unknown as Request;
        const res = {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(data: Record<string, unknown>) {
            resolve({ statusCode, payload: data });
            return this;
          },
        } as unknown as Response;
        routeHandler(req, res, (err) => {
          if (err) reject(err);
        });
      });

    try {
      const createdRes = await invokeRoute(postHandler, {
        name: 'GridMind AI Platform',
        shortDescription: 'Automated business analytics and intelligent workflow orchestration.',
        liveLinkLabel: 'Open App',
        seoTitle: 'GridMind AI | Workflow Automation Platform',
        seoDescription: 'Automate enterprise operations with GridMind AI. Explore the live app today.',
        canonicalUrl: '/products/gridmind-ai',
        ogImage: 'https://imgur.com/xYz9876',
        noIndex: false,
        focusKeyword: 'AI workflow automation',
      });
      assert.equal(createdRes.statusCode, 201);
      assert.equal(recordedCreates[0].liveLinkLabel, 'Open App');
      assert.equal(recordedCreates[0].seoTitle, 'GridMind AI | Workflow Automation Platform');
      assert.equal(
        recordedCreates[0].seoDescription,
        'Automate enterprise operations with GridMind AI. Explore the live app today.'
      );
      assert.equal(recordedCreates[0].canonicalUrl, '/products/gridmind-ai');
      assert.equal(recordedCreates[0].ogImage, 'https://i.imgur.com/xYz9876.jpg');
      assert.equal(recordedCreates[0].noIndex, false);
      assert.equal(recordedCreates[0].focusKeyword, 'AI workflow automation');

      const r1 = await invokeRoute(
        handler,
        {
          liveLinkLabel: 'Open Website',
          seoTitle: 'GridMind AI | NexaFlow',
          seoDescription: 'Updated product search summary.',
          canonicalUrl: 'https://nexaflowtech.com/products/gridmind-ai',
          focusKeyword: 'AI automation',
          ogImage: 'https://imgur.com/xYz9876',
          noIndex: false,
        },
        { id: productId }
      );
      assert.equal(r1.statusCode, 200);
      assert.equal(recordedUpdates[0].liveLinkLabel, 'Open Website');
      assert.equal(recordedUpdates[0].seoTitle, 'GridMind AI | NexaFlow');
      assert.equal(recordedUpdates[0].seoDescription, 'Updated product search summary.');
      assert.equal(recordedUpdates[0].canonicalUrl, 'https://nexaflowtech.com/products/gridmind-ai');
      assert.equal(recordedUpdates[0].ogImage, 'https://i.imgur.com/xYz9876.jpg');
      assert.equal(recordedUpdates[0].noIndex, false);
      assert.equal(recordedUpdates[0].focusKeyword, 'AI automation');
      assert.equal('published' in recordedUpdates[0], false);
    } finally {
      (Product as unknown as Record<string, unknown>).findOne = origFindOne;
      (Product as unknown as Record<string, unknown>).create = origCreate;
      (Product as unknown as Record<string, unknown>).findByIdAndUpdate = origFindByIdAndUpdate;
      (AdminActivity as unknown as Record<string, unknown>).create = origActivityCreate;
    }
  });
});

describe('Compound indexes & rich-text HTML sanitization / helpers', () => {
  const hasCompoundIndex = (
    model: mongoose.Model<any>,
    expectedKeys: Array<[string, 1 | -1]>
  ) => {
    const indexes = model.schema.indexes();
    return indexes.some(([spec]) => {
      const entries = Object.entries(spec);
      if (entries.length !== expectedKeys.length) return false;
      return expectedKeys.every(
        ([key, dir], idx) => entries[idx]?.[0] === key && entries[idx]?.[1] === dir
      );
    });
  };

  test('models define expected compound indexes on User, SupportTicket, Enrolment, Payment, Article, Lesson, CourseReview', () => {
    assert.equal(hasCompoundIndex(User, [['role', 1], ['createdAt', -1]]), true);
    assert.equal(hasCompoundIndex(User, [['role', 1], ['active', 1]]), true);
    assert.equal(hasCompoundIndex(SupportTicket, [['status', 1], ['updatedAt', -1]]), true);
    assert.equal(hasCompoundIndex(SupportTicket, [['courseId', 1], ['status', 1]]), true);
    assert.equal(hasCompoundIndex(Enrolment, [['status', 1], ['courseId', 1]]), true);
    assert.equal(
      hasCompoundIndex(Enrolment, [
        ['userId', 1],
        ['status', 1],
        ['activatedAt', -1],
      ]),
      true
    );
    assert.equal(hasCompoundIndex(Payment, [['status', 1], ['createdAt', -1]]), true);
    assert.equal(
      hasCompoundIndex(Article, [
        ['status', 1],
        ['publishedAt', -1],
        ['createdAt', -1],
      ]),
      true
    );
    assert.equal(
      hasCompoundIndex(Lesson, [
        ['courseId', 1],
        ['published', 1],
        ['order', 1],
      ]),
      true
    );
    assert.equal(
      hasCompoundIndex(CourseReview, [
        ['courseId', 1],
        ['status', 1],
        ['createdAt', -1],
      ]),
      true
    );
  });

  test('sanitizeRichHtml preserves safe Tiptap formatting and strips XSS vectors', () => {
    const dirty =
      '<h2 style="text-align:center">Architecture <mark data-color="#FEF08A">Guide</mark></h2>' +
      '<p><span style="color:#176BFF;font-size:18px">Overview</span> with <a href="https://example.com" onclick="alert(1)">reference</a>.</p>' +
      '<p><a href="javascript:alert(2)">Bad link</a></p>' +
      '<img src="https://imgur.com/aBcDe12" data-align="right" onerror="alert(3)" alt="Diagram" />' +
      '<table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody><tr><td>Latency</td><td>12ms</td></tr></tbody></table>' +
      '<script>window.pwned = true;</script><iframe src="https://evil.test"></iframe>';

    const clean = sanitizeRichHtml(dirty);
    assert.match(clean, /<h2[^>]*text-align:center[^>]*>/i);
    assert.match(clean, /<mark data-color="#FEF08A">/);
    assert.match(clean, /<a href="https:\/\/example\.com"[^>]*rel="noopener noreferrer"[^>]*>/);
    assert.match(clean, /<img src="https:\/\/i\.imgur\.com\/aBcDe12\.jpg"[^>]*data-align="right"/);
    assert.match(clean, /<table><thead><tr><th>Metric<\/th>/);
    assert.equal(/<script|onerror|onclick|javascript:|<iframe/i.test(clean), false);
  });

  test('richText helpers extract plain text, count words/reading time, and upgrade legacy plaintext safely', () => {
    assert.equal(isHtmlContent('<p>Hello <strong>world</strong></p>'), true);
    assert.equal(isHtmlContent('Plain legacy copy with no tags'), false);

    assert.equal(
      extractPlainText('<h2>Overview</h2><p>Fast &amp; reliable <strong>systems</strong>.</p>'),
      'Overview Fast & reliable systems.'
    );
    assert.equal(countWordsFromRichContent('<p>One two three four</p>'), 4);
    assert.equal(estimateReadingTimeMinutes('<p>' + 'word '.repeat(410) + '</p>'), 3);

    assert.equal(
      plainTextToHtml('First paragraph.\nLine two.\n\nSecond <paragraph>.'),
      '<p>First paragraph.<br />Line two.</p><p>Second &lt;paragraph&gt;.</p>'
    );
  });

  test('sanitize-html resolves CommonJS htmlparser2 (prevents Vercel ERR_REQUIRE_ESM startup crash)', () => {
    const req = createRequire(import.meta.url);
    const sanitizeHtmlEntry = req.resolve('sanitize-html');
    const hpEntry = req.resolve('htmlparser2', { paths: [path.dirname(sanitizeHtmlEntry)] });
    let dir = path.dirname(hpEntry);
    let hpPkg: { version?: string; type?: string } | null = null;
    while (dir.length > 1) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
          name?: string;
          version?: string;
          type?: string;
        };
        if (parsed.name === 'htmlparser2') {
          hpPkg = parsed;
          break;
        }
      }
      dir = path.dirname(dir);
    }
    assert.ok(hpPkg, 'Expected htmlparser2 package.json to be found');
    assert.notEqual(
      hpPkg.type,
      'module',
      `htmlparser2@${hpPkg.version} must be CommonJS for sanitize-html require() compatibility`
    );
  });

  test('server routes do not use deprecated Mongoose { new: true } option', () => {
    const serverDir = path.resolve(process.cwd(), 'server');
    const walk = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) files.push(...walk(full));
        else if (e.isFile() && /\.(ts|js|mjs|cjs)$/.test(e.name)) files.push(full);
      }
      return files;
    };
    const offending: string[] = [];
    for (const file of walk(serverDir)) {
      const text = fs.readFileSync(file, 'utf8');
      if (/\bnew\s*:\s*true\b/.test(text)) {
        offending.push(path.relative(process.cwd(), file));
      }
    }
    assert.deepEqual(offending, []);
  });
});

describe('Agentic Discovery, llms.txt, MCP Catalog, RFC 8288 Link headers & Markdown Twins', () => {
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    const app = createExpressApp();
    app.get('*', (req, res, next) => {
      if (
        req.path.startsWith('/api') ||
        req.path.startsWith('/.well-known') ||
        req.path.startsWith('/mcp') ||
        req.path.endsWith('.md')
      ) {
        return next();
      }
      return void renderSeoInjectedHtml(req, res);
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  test('serves /.well-known/agent-skills/index.json with skill names, descriptions, and valid SKILL.md targets', async () => {
    const res = await fetch(`${baseUrl}/.well-known/agent-skills/index.json`);
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-type')), /application\/json/i);
    const body = (await res.json()) as {
      skills?: Array<{ name?: string; description?: string; url?: string }>;
    };
    assert.ok(Array.isArray(body.skills) && body.skills.length >= 4);
    for (const skill of body.skills) {
      assert.ok(skill.name && skill.name.trim().length > 0);
      assert.ok(skill.description && skill.description.trim().length > 20);
      assert.ok(skill.url && skill.url.includes('/.well-known/agent-skills/'));
    }

    const firstSkillUrl = new URL(body.skills[0].url!);
    const skillMdRes = await fetch(`${baseUrl}${firstSkillUrl.pathname}`);
    assert.equal(skillMdRes.status, 200);
    assert.match(String(skillMdRes.headers.get('content-type')), /text\/markdown/i);
    const skillMdText = await skillMdRes.text();
    assert.match(skillMdText, /^#\s+/);
  });

  test('serves /llms.txt as plain text (>=100 chars) with real product info, docs links, and MCP server info', async () => {
    const res = await fetch(`${baseUrl}/llms.txt`);
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-type')), /text\/plain/i);
    const text = await res.text();
    assert.ok(text.length >= 300);
    assert.match(text, /^#\s+/);
    assert.equal(/<!doctype html>/i.test(text), false);
    assert.match(text, /\/index\.md/);
    assert.match(text, /\/llms-full\.txt/);
    assert.match(text, /\/api\/llms\.txt/);
    assert.match(text, /\/agents\.md/);
    assert.match(text, /##\s+When to Use This/i);
    assert.ok(text.length < 30000);
    assert.match(text, /\/mcp\/server-card/);
    assert.match(text, /\/\.well-known\/ard\.json/);

    const [fullRes, apiLlmsRes, agentsMdRes, llmsMdRes] = await Promise.all([
      fetch(`${baseUrl}/llms-full.txt`),
      fetch(`${baseUrl}/api/llms.txt`),
      fetch(`${baseUrl}/agents.md`),
      fetch(`${baseUrl}/llms.md`),
    ]);
    assert.equal(fullRes.status, 200);
    assert.equal(apiLlmsRes.status, 200);
    assert.equal(agentsMdRes.status, 200);
    assert.equal(llmsMdRes.status, 200);

    const fullText = await fullRes.text();
    assert.ok(fullText.length > text.length);
    assert.match(fullText, /^#\s+/);

    assert.match(String(agentsMdRes.headers.get('content-type')), /text\/markdown/i);
    const agentsMdText = await agentsMdRes.text();
    assert.match(agentsMdText, /^#\s+/);
    assert.match(agentsMdText, /##\s+When to Use This/i);
    assert.match(String(llmsMdRes.headers.get('content-type')), /text\/markdown/i);
    const llmsMdText = await llmsMdRes.text();
    assert.match(llmsMdText, /^#\s+/);
    assert.match(llmsMdText, /##\s+When to Use This/i);
  });

  test('serves >=500 chars raw HTML, sequential headings, homepage meta signals, Organization + ItemList JSON-LD, and real /about /contact /privacy pages', async () => {
    const stripTagsToText = (fragment: string) =>
      fragment
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const homeRes = await fetch(`${baseUrl}/`, { headers: { Accept: 'text/html' } });
    assert.equal(homeRes.status, 200);
    assert.match(String(homeRes.headers.get('content-type')), /text\/html/i);
    assert.match(String(homeRes.headers.get('vary')), /\bAccept\b/i);

    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /<html\b[^>]*\blang=["']en["']/i);
    assert.match(homeHtml, /<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']https?:\/\/[^"']+\/["']/i);
    assert.match(homeHtml, /<meta\b[^>]*\bproperty=["']og:image["'][^>]*\bcontent=["']https?:\/\/[^"']+["']/i);
    assert.match(homeHtml, /<meta\b[^>]*\bproperty=["']og:type["'][^>]*\bcontent=["']website["']/i);

    const mainMatch = homeHtml.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    assert.ok(mainMatch?.[1], 'Homepage raw HTML should include <main>');
    const homeVisibleText = stripTagsToText(mainMatch[1]);
    assert.ok(
      homeVisibleText.length >= 500,
      `Expected >= 500 chars in homepage raw HTML, got ${homeVisibleText.length}`
    );

    const headingMatches = Array.from(mainMatch[1].matchAll(/<h([1-6])\b/gi)).map((m) =>
      Number(m[1])
    );
    assert.equal(headingMatches.filter((lvl) => lvl === 1).length, 1, 'Expected exactly one H1');
    assert.equal(headingMatches[0], 1, 'First heading must be H1');
    for (let i = 1; i < headingMatches.length; i += 1) {
      assert.ok(
        headingMatches[i] <= headingMatches[i - 1] + 1,
        `Heading level jumped from H${headingMatches[i - 1]} to H${headingMatches[i]}`
      );
    }

    const ldMatch = homeHtml.match(/<script\b[^>]*id=["']nf-jsonld["'][^>]*>([\s\S]*?)<\/script>/i);
    assert.ok(ldMatch?.[1], 'Expected JSON-LD script on homepage');
    const graph = JSON.parse(ldMatch[1]) as Array<Record<string, any>>;
    assert.ok(Array.isArray(graph));

    const org = graph.find((node) => node['@type'] === 'Organization');
    assert.ok(org, 'Expected Organization JSON-LD on homepage');
    assert.ok(typeof org.url === 'string' && org.url.startsWith('http'));
    assert.ok(Array.isArray(org.sameAs) && org.sameAs.length >= 2);
    assert.equal(org.contactPoint?.['@type'], 'ContactPoint');
    assert.ok(org.contactPoint?.contactType);
    assert.ok(org.contactPoint?.email);
    assert.equal(org.address?.['@type'], 'PostalAddress');
    assert.ok(org.address?.addressCountry);

    const itemList = graph.find((node) => node['@type'] === 'ItemList');
    assert.ok(itemList, 'Expected ItemList JSON-LD on homepage');
    assert.ok(Array.isArray(itemList.itemListElement) && itemList.itemListElement.length >= 4);
    assert.ok(itemList.itemListElement[0]?.url?.startsWith('http'));

    for (const corePage of ['/about', '/contact', '/privacy']) {
      const res = await fetch(`${baseUrl}${corePage}`, { headers: { Accept: 'text/html' } });
      assert.equal(res.status, 200, `Expected 200 for ${corePage}`);
      const html = await res.text();
      const pageMain = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] || '';
      const pageText = stripTagsToText(pageMain);
      assert.ok(
        pageText.length >= 500,
        `Expected >= 500 chars on ${corePage}, got ${pageText.length}`
      );

      const mdRes = await fetch(`${baseUrl}${corePage}.md`);
      assert.equal(mdRes.status, 200, `Expected 200 for ${corePage}.md`);
      assert.match(String(mdRes.headers.get('content-type')), /text\/markdown/i);
      const md = await mdRes.text();
      assert.match(md, /^#\s+/);
      assert.ok(md.length >= 500, `Expected >= 500 chars for ${corePage}.md`);
    }
  });

  test('negotiates Markdown vs HTML accurately on GET / via Accept header with Vary: Accept', async () => {
    const mdHomeRes = await fetch(`${baseUrl}/`, { headers: { Accept: 'text/markdown' } });
    assert.equal(mdHomeRes.status, 200);
    assert.match(String(mdHomeRes.headers.get('content-type')), /text\/markdown/i);
    assert.match(String(mdHomeRes.headers.get('vary')), /\bAccept\b/i);
    const mdHomeText = await mdHomeRes.text();
    assert.match(mdHomeText, /^#\s+/);
    assert.ok(mdHomeText.length >= 500);
    assert.equal(/<!doctype html>/i.test(mdHomeText), false);

    const htmlHomeRes = await fetch(`${baseUrl}/`, { headers: { Accept: 'text/html' } });
    assert.equal(htmlHomeRes.status, 200);
    assert.match(String(htmlHomeRes.headers.get('content-type')), /text\/html/i);
    assert.match(String(htmlHomeRes.headers.get('vary')), /\bAccept\b/i);
    const htmlHomeText = await htmlHomeRes.text();
    assert.match(htmlHomeText, /^<!doctype html>/i);

    const htmlPreferredRes = await fetch(`${baseUrl}/`, {
      headers: { Accept: 'text/html, text/markdown;q=0.8' },
    });
    assert.match(String(htmlPreferredRes.headers.get('content-type')), /text\/html/i);

    const mdPreferredRes = await fetch(`${baseUrl}/`, {
      headers: { Accept: 'text/markdown, text/html;q=0.8' },
    });
    assert.match(String(mdPreferredRes.headers.get('content-type')), /text\/markdown/i);
  });

  test('serves /.well-known/ard.json and /.well-known/ai-catalog.json with urn:air identifiers, media types, url XOR data, typed OpenAPI operationIds, and Streamable HTTP MCP', async () => {
    const [ardRes, aiCatRes, cardRes, apiCatRes, openApiRes] = await Promise.all([
      fetch(`${baseUrl}/.well-known/ard.json`),
      fetch(`${baseUrl}/.well-known/ai-catalog.json`),
      fetch(`${baseUrl}/mcp/server-card`),
      fetch(`${baseUrl}/.well-known/api-catalog`),
      fetch(`${baseUrl}/.well-known/openapi.json`),
    ]);

    assert.equal(ardRes.status, 200);
    assert.equal(aiCatRes.status, 200);
    assert.equal(cardRes.status, 200);
    assert.equal(apiCatRes.status, 200);
    assert.equal(openApiRes.status, 200);

    type CatalogEntry = {
      identifier?: string;
      type?: string;
      url?: string;
      data?: unknown;
    };
    const ard = (await ardRes.json()) as {
      specVersion?: string;
      host?: { identifier?: string };
      entries?: CatalogEntry[];
    };
    const aiCat = (await aiCatRes.json()) as {
      specVersion?: string;
      entries?: CatalogEntry[];
      servers?: Array<{
        identifier?: string;
        type?: string;
        $schema?: string;
        name?: string;
        description?: string;
        version?: string;
        serverUrl?: string;
        remotes?: Array<{ type?: string; url?: string }>;
        tools?: unknown;
        url?: string;
      }>;
    };
    const card = (await cardRes.json()) as {
      $schema?: string;
      name?: string;
      description?: string;
      version?: string;
      serverUrl?: string;
      remotes?: Array<{ type?: string; url?: string }>;
      tools?: unknown;
    };
    const apiCat = (await apiCatRes.json()) as { linkset?: Array<Record<string, unknown>> };
    const openApi = (await openApiRes.json()) as {
      openapi?: string;
      paths?: Record<string, Record<string, { operationId?: string; description?: string; responses?: Record<string, any>; requestBody?: any }>>;
      components?: { schemas?: Record<string, unknown> };
    };

    const EXPECTED_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
    assert.equal(card.$schema, EXPECTED_SCHEMA);
    assert.match(String(card.name), /^[a-z0-9-]+(\.[a-z0-9-]+)+\/[a-z0-9-]+$/);
    assert.ok(card.description && card.description.length <= 100);
    assert.equal(card.version, '1.0.0');
    assert.ok(card.serverUrl?.endsWith('/mcp'));
    assert.equal(card.remotes?.[0]?.url, card.serverUrl);
    assert.equal('tools' in card, false, 'Server card must omit tools[] per extension schema');

    for (const catalog of [ard, aiCat]) {
      assert.ok(Array.isArray(catalog.entries) && catalog.entries.length >= 5);
      for (const entry of catalog.entries) {
        assert.match(
          String(entry.identifier || ''),
          /^urn:air:[a-z0-9.-]+(:[a-z0-9._-]+)+$/,
          `Expected urn:air identifier on catalog entry, got ${entry.identifier}`
        );
        assert.match(
          String(entry.type || ''),
          /^[a-z]+\/[a-z0-9.+-]+$/i,
          `Expected MIME media type on catalog entry, got ${entry.type}`
        );
        const hasUrl = typeof entry.url === 'string' && entry.url.startsWith('http');
        const hasData = entry.data !== undefined && entry.data !== null;
        assert.notEqual(
          hasUrl,
          hasData,
          `Catalog entry ${entry.identifier} must have strictly one of url or data`
        );
      }
      const entryTypes = new Set(catalog.entries.map((e) => e.type));
      assert.ok(entryTypes.has('application/mcp-server-card+json'));
      assert.ok(entryTypes.has('application/agent-skills+json'));
      assert.ok(entryTypes.has('application/openapi+json'));
      assert.ok(entryTypes.has('text/markdown'));
    }

    assert.equal(aiCat.servers?.[0]?.$schema, EXPECTED_SCHEMA);
    assert.equal(aiCat.servers?.[0]?.name, card.name);
    assert.equal(aiCat.servers?.[0]?.remotes?.[0]?.url, card.serverUrl);
    assert.equal('tools' in (aiCat.servers?.[0] || {}), false);

    assert.match(String(apiCatRes.headers.get('content-type')), /application\/linkset\+json/i);
    assert.ok(Array.isArray(apiCat.linkset) && apiCat.linkset.length >= 1);

    // OpenAPI 3.1 validation: unique operationIds, descriptions, typed schemas
    assert.equal(openApi.openapi, '3.1.0');
    assert.ok(openApi.components?.schemas && Object.keys(openApi.components.schemas).length >= 10);
    const seenOps = new Set<string>();
    const paths = openApi.paths || {};
    assert.ok(Object.keys(paths).length >= 10);
    for (const [routePath, methods] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(methods)) {
        assert.ok(op.operationId && /^[a-zA-Z0-9_]+$/.test(op.operationId), `Missing valid operationId on ${method.toUpperCase()} ${routePath}`);
        assert.equal(seenOps.has(op.operationId), false, `Duplicate operationId ${op.operationId}`);
        seenOps.add(op.operationId);
        assert.ok(op.description && op.description.length >= 20, `Missing description on ${op.operationId}`);
        assert.ok(
          op.responses?.['200']?.content?.['application/json']?.schema ||
            op.responses?.['201']?.content?.['application/json']?.schema,
          `Expected typed response schema on ${op.operationId}`
        );
      }
    }
    assert.ok(paths['/api/public/leads']?.post?.requestBody?.content?.['application/json']?.schema);

    // Streamable HTTP MCP session, SSE negotiation, tools/list, tools/call, DELETE /mcp
    const mcpInitRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(mcpInitRes.status, 200);
    const sessionId = mcpInitRes.headers.get('mcp-session-id');
    assert.ok(sessionId && sessionId.length >= 8, 'Expected Mcp-Session-Id response header');
    assert.ok(mcpInitRes.headers.get('mcp-protocol-version'));
    const mcpInit = (await mcpInitRes.json()) as { result?: { serverInfo?: { name?: string } } };
    assert.equal(mcpInit.result?.serverInfo?.name, card.name);

    const mcpSseRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpSseRes.status, 200);
    assert.match(String(mcpSseRes.headers.get('content-type')), /text\/event-stream/i);
    assert.equal(mcpSseRes.headers.get('mcp-session-id'), sessionId);
    const sseText = await mcpSseRes.text();
    assert.match(sseText, /^event: message\ndata: /);
    const sseJson = JSON.parse(sseText.replace(/^event: message\ndata: /, '').trim()) as {
      result?: { tools?: Array<{ name?: string }> };
    };
    const toolNames = (sseJson.result?.tools || []).map((t) => t.name);
    assert.ok(toolNames.length >= 10);
    assert.ok(toolNames.includes('submit_consultation_enquiry'));
    assert.ok(toolNames.includes('get_product_details'));
    assert.ok(toolNames.includes('get_course_details'));

    const mcpToolRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_product_details', arguments: { slug: 'gridmind-ai' } },
      }),
    });
    assert.equal(mcpToolRes.status, 200);
    const mcpTool = (await mcpToolRes.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    assert.match(String(mcpTool.result?.content?.[0]?.text), /GridMind AI/);

    const mcpDeleteRes = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId },
    });
    assert.equal(mcpDeleteRes.status, 200);
  });

  test('returns real HTTP 404 with Markdown error body pointing to llms.txt and sitemap for unknown routes', async () => {
    const res = await fetch(`${baseUrl}/some-path-that-does-not-exist`, {
      headers: { Accept: 'text/markdown' },
    });
    assert.equal(res.status, 404);
    assert.match(String(res.headers.get('content-type')), /text\/markdown/i);
    assert.match(String(res.headers.get('vary')), /\bAccept\b/i);
    const body = await res.text();
    assert.match(body, /^#\s+/);
    assert.ok(body.length >= 100);
    assert.equal(/<!doctype html>/i.test(body), false);
    assert.match(body, /\/llms\.txt/);
    assert.match(body, /\/sitemap\.xml/);
    assert.match(body, /\/index\.md/);

    const mdMissingRes = await fetch(`${baseUrl}/some-path-that-does-not-exist.md`);
    assert.equal(mdMissingRes.status, 404);
    assert.match(String(mdMissingRes.headers.get('content-type')), /text\/markdown/i);
    assert.match(await mdMissingRes.text(), /\/llms\.txt/);
  });

  test('registers WebMCP tools via document.modelContext.registerTool() with navigator.modelContext trailing fallback', async () => {
    const { registerNexaFlowWebMcpTools } = await import('../src/utils/webmcp.js');
    const docTools: Array<{ name: string; execute: (args: Record<string, unknown>) => unknown }> = [];
    const navTools: Array<{ name: string }> = [];
    const navigatedPaths: string[] = [];

    // 1. Both document.modelContext and navigator.modelContext present -> document.modelContext MUST win
    const cleanupDoc = registerNexaFlowWebMcpTools({
      navigate: (to) => navigatedPaths.push(to),
      doc: {
        modelContext: {
          registerTool: (tool: { name: string; execute: (args: Record<string, unknown>) => unknown }) => {
            docTools.push(tool);
            return { unregister: () => {} };
          },
        },
      },
      nav: {
        modelContext: {
          registerTool: (tool: { name: string }) => {
            navTools.push(tool);
          },
        },
      },
    });
    assert.ok(docTools.length >= 5, 'Should register >= 5 WebMCP tools on document.modelContext');
    assert.equal(navTools.length, 0, 'Should not call navigator.modelContext when document.modelContext exists');
    const navTool = docTools.find((t) => t.name === 'navigate_nexaflow_page');
    assert.ok(navTool);
    navTool.execute({ path: '/solutions' });
    assert.deepEqual(navigatedPaths, ['/solutions']);
    cleanupDoc();

    // 2. Fallback when document.modelContext is absent -> uses navigator.modelContext.registerTool
    const fallbackTools: string[] = [];
    const cleanupNav = registerNexaFlowWebMcpTools({
      navigate: () => {},
      doc: {},
      nav: {
        modelContext: {
          registerTool: (tool: { name: string }) => {
            fallbackTools.push(tool.name);
          },
        },
      },
    });
    assert.ok(fallbackTools.includes('search_nexaflow_catalog'));
    assert.ok(fallbackTools.includes('submit_consultation_enquiry'));
    cleanupNav();
  });

  test('advertises RFC 8288 Link headers and <link rel="alternate" type="text/markdown"> pointing to real Markdown starting with #', async () => {
    const routes = ['/', '/about', '/privacy', '/solutions', '/products/gridmind-ai', '/learn', '/contact'];
    for (const route of routes) {
      const htmlRes = await fetch(`${baseUrl}${route}`);
      assert.equal(htmlRes.status, 200, `Expected 200 for ${route}`);

      const linkHeader = String(htmlRes.headers.get('link') || '');
      assert.match(linkHeader, /<\/sitemap\.xml>;\s*rel="sitemap"/);
      assert.match(linkHeader, /rel="alternate";\s*type="text\/markdown"/);
      assert.match(linkHeader, /rel="service-desc";\s*type="application\/openapi\+json"/);
      assert.match(linkHeader, /rel="api-catalog";\s*type="application\/linkset\+json"/);

      const html = await htmlRes.text();
      const altMatch = html.match(
        /<link\b[^>]*rel=["']alternate["'][^>]*type=["']text\/markdown["'][^>]*href=["']([^"']+)["']/i
      );
      assert.ok(altMatch?.[1], `Expected markdown <link rel="alternate"> in HTML for ${route}`);

      const targetUrl = new URL(altMatch[1], baseUrl);
      const mdRes = await fetch(`${baseUrl}${targetUrl.pathname}`);
      assert.equal(mdRes.status, 200, `Expected 200 for markdown target ${targetUrl.pathname}`);
      assert.match(String(mdRes.headers.get('content-type')), /text\/markdown/i);
      const mdBody = await mdRes.text();
      assert.match(mdBody, /^#\s+/, `Markdown for ${route} must start with an H1 heading`);
      assert.equal(/<!doctype html>/i.test(mdBody), false);
    }

    // Also verify Accept: text/markdown content negotiation
    const acceptMdRes = await fetch(`${baseUrl}/products/gridmind-ai`, {
      headers: { Accept: 'text/markdown' },
    });
    assert.equal(acceptMdRes.status, 200);
    assert.match(String(acceptMdRes.headers.get('content-type')), /text\/markdown/i);
    const acceptMdText = await acceptMdRes.text();
    assert.match(acceptMdText, /^#\s+GridMind AI/);
  });
});


