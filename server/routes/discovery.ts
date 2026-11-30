import { NextFunction, Request, Response } from 'express';
import { connectDB, isDBConfigured } from '../db.js';
import { DEFAULT_PRODUCTS, DEFAULT_SERVICES, DEFAULT_SITE_SETTINGS } from '../defaults.js';
import { createAsyncRouter, stripHtmlTags } from '../middleware/auth.js';
import {
  Article,
  Course,
  CourseReview,
  Lesson,
  Module,
  Product,
  Service,
  SiteSettings,
} from '../models.js';
import { extractPlainText } from '../shared/richText.js';
import {
  buildDiscoveryLinkHeaderValue,
  cleanText,
  isPrivateOrUtilityPath,
  LEGAL_PAGE_LABELS,
  normalizeSeoPath,
  normalizeSlug,
  resolveSiteContext,
  STATIC_PAGE_DEFAULTS,
} from './seo.js';

const router = createAsyncRouter();

interface AgentSkillDefinition {
  name: string;
  title: string;
  type: 'skill-md';
  description: string;
  endpoint: string;
  method: string;
  instructions: string;
}

const AGENT_SKILLS: AgentSkillDefinition[] = [
  {
    name: 'catalog-discovery',
    title: 'Catalog Discovery & Search',
    type: 'skill-md',
    description:
      'Discover and search all published NexaFlow Technologies AI solutions, software products, NexaFlow Learn courses, and engineering articles.',
    endpoint: '/api/seo/catalog-index',
    method: 'GET',
    instructions: [
      'Use `GET /api/seo/catalog-index` to retrieve a consolidated JSON directory of published services, products, courses, articles, and CMS pages.',
      'Optional query parameter: `?type=courses|products|services|articles|pages`.',
      'For keyword search across solutions, products, and courses, call `GET /api/public/search?q=<query>`.',
    ].join('\n\n'),
  },
  {
    name: 'course-curriculum-lookup',
    title: 'Course Curriculum & Pricing Lookup',
    type: 'skill-md',
    description:
      'Inspect NexaFlow Learn online courses, structured module/lesson curricula, pricing, and verified learner reviews.',
    endpoint: '/api/public/courses',
    method: 'GET',
    instructions: [
      'List all published courses with module/lesson counts and ratings (when enabled) via `GET /api/public/courses`.',
      'Inspect a specific course syllabus and public metadata via `GET /api/public/courses/{slug}` or its Markdown twin at `/learn/{slug}.md`.',
    ].join('\n\n'),
  },
  {
    name: 'solution-and-product-specs',
    title: 'Engineering Solutions & Software Products',
    type: 'skill-md',
    description:
      'Retrieve technical deliverables, problems addressed, architecture overviews, pricing status, and live website/app links for NexaFlow services and products such as GridMind AI.',
    endpoint: '/api/public/products',
    method: 'GET',
    instructions: [
      'List engineering services via `GET /api/public/services` or `GET /api/public/services/{slug}` (Markdown twins: `/solutions.md`, `/solutions/{slug}.md`).',
      'List software products via `GET /api/public/products` or `GET /api/public/products/{slug}` (Markdown twins: `/products.md`, `/products/{slug}.md`).',
    ].join('\n\n'),
  },
  {
    name: 'consultation-enquiry',
    title: 'Project Consultation & Training Enquiry',
    type: 'skill-md',
    description:
      'Submit structured consultation, product, or training enquiries to the NexaFlow Technologies engineering team.',
    endpoint: '/api/public/leads',
    method: 'POST',
    instructions: [
      'Submit enquiries with `POST /api/public/leads` (`Content-Type: application/json`).',
      'Required fields: `fullName`, `email`, `interestType`, `interestName`, `description`, `preferredContact`, and `consentGiven: true`.',
    ].join('\n\n'),
  },
  {
    name: 'markdown-content-reader',
    title: 'Markdown Twins Reader',
    type: 'skill-md',
    description:
      'Fetch clean, token-efficient Markdown representations of any public NexaFlow page via `.md` alternate URLs or `Accept: text/markdown`.',
    endpoint: '/index.md',
    method: 'GET',
    instructions: [
      'Every public HTML route advertises `<link rel="alternate" type="text/markdown" href="...">` and an RFC 8288 `Link:` header.',
      'Append `.md` to any public path (or use `/index.md` for `/`), or send `Accept: text/markdown` to retrieve Markdown starting with an H1 heading.',
    ].join('\n\n'),
  },
  {
    name: 'mcp-knowledge-server',
    title: 'NexaFlow MCP Knowledge Server',
    type: 'skill-md',
    description:
      'Connect via Model Context Protocol (MCP) Streamable HTTP JSON-RPC 2.0 at `/mcp` to invoke catalog search, course lookup, and product specification tools.',
    endpoint: '/mcp',
    method: 'POST',
    instructions: [
      'Inspect server capabilities and tools via `GET /mcp/server-card` or `GET /.well-known/ai-catalog.json`.',
      'Send JSON-RPC 2.0 MCP requests (`initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) to `POST /mcp`.',
    ].join('\n\n'),
  },
];

function htmlToCleanMarkdown(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let text = raw.trim();
  if (!/<[a-z][\s\S]*>/i.test(text)) {
    return text.replace(/\r\n/g, '\n').trim();
  }
  text = text
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n\n')
    .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, '\n#### $1\n\n')
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
    .replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/(ul|ol|blockquote)>/gi, '\n');
  text = stripHtmlTags(text)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || extractPlainText(raw);
}

function setPublicDiscoveryHeaders(res: Response, contentType: string, cacheSeconds = 300) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization');
  res.setHeader(
    'Cache-Control',
    cacheSeconds > 0
      ? `public, max-age=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 2}`
      : 'no-store'
  );
}

const MCP_TOOLS = [
  {
    name: 'search_nexaflow_catalog',
    description:
      'Search published NexaFlow Technologies AI solutions, software products, and NexaFlow Learn courses by keyword.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keyword or phrase to match against offerings (optional).',
        },
      },
    },
  },
  {
    name: 'get_course_details',
    description:
      'Retrieve syllabus modules, published lessons, pricing, and metadata for a NexaFlow Learn course by slug.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Course URL slug.' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'get_product_details',
    description:
      'Retrieve features, benefits, pricing status, and live URL for a NexaFlow software product by slug.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Product URL slug (e.g. gridmind-ai).' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'list_solutions',
    description: 'List all published NexaFlow AI, Data, and Web Engineering solutions.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const MCP_RESOURCES = [
  {
    uri: 'nexaflow://llms.txt',
    name: 'NexaFlow llms.txt',
    description: 'AI-readable overview of NexaFlow Technologies and links to Markdown twins.',
    mimeType: 'text/plain',
  },
  {
    uri: 'nexaflow://catalog',
    name: 'NexaFlow Public Catalog',
    description: 'Consolidated JSON directory of published services, products, and courses.',
    mimeType: 'application/json',
  },
];

function buildReverseDnsServerName(baseUrl: string): string {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    if (
      !hostname ||
      hostname === 'localhost' ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ||
      hostname.includes(':')
    ) {
      return 'com.nexaflowtech/mcp';
    }
    const parts = hostname.split('.').filter(Boolean);
    if (parts.length < 2) return 'com.nexaflowtech/mcp';
    return `${parts.reverse().join('.')}/mcp`;
  } catch {
    return 'com.nexaflowtech/mcp';
  }
}

function buildMcpServerCard(baseUrl: string, siteName: string) {
  const serverUrl = `${baseUrl}/mcp`;
  const rawDescription = `${siteName} MCP server for AI solutions, products, courses, and search.`;
  const description =
    rawDescription.length <= 100
      ? rawDescription
      : 'NexaFlow MCP server for AI solutions, software products, courses, and search.';

  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: buildReverseDnsServerName(baseUrl),
    title: `${siteName} Catalog MCP Server`,
    description,
    version: '1.0.0',
    serverUrl,
    remotes: [
      {
        type: 'streamable-http',
        url: serverUrl,
      },
    ],
    authentication: {
      required: false,
      type: 'none',
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false },
    },
    documentation: `${baseUrl}/llms.txt`,
  };
}

function buildUnifiedCatalogPayload(baseUrl: string, siteName: string, description: string) {
  const serverCard = buildMcpServerCard(baseUrl, siteName);
  const cardUrl = `${baseUrl}/mcp/server-card`;
  return {
    $schema: 'https://agenticresourcediscovery.org/schemas/v1/ard.json',
    version: '1.0.0',
    ardVersion: '1.0',
    organization: {
      name: siteName,
      url: baseUrl,
      description,
    },
    name: `${siteName} Agentic Resource Catalog`,
    description,
    url: baseUrl,
    llmsTxt: `${baseUrl}/llms.txt`,
    sitemap: `${baseUrl}/sitemap.xml`,
    servers: [
      {
        ...serverCard,
        type: 'mcp',
        transport: 'streamable-http',
        url: serverCard.serverUrl,
        serverCardUrl: cardUrl,
        card_url: cardUrl,
        card: serverCard,
      },
    ],
    resources: [
      {
        id: 'nexaflow-catalog-mcp',
        type: 'mcp-server',
        name: serverCard.title,
        description: serverCard.description,
        url: serverCard.serverUrl,
        cardUrl,
        specUrl: cardUrl,
        transport: 'streamable-http',
      },
      {
        id: 'nexaflow-agent-skills',
        type: 'agent-skills',
        name: `${siteName} Agent Skills Index`,
        description:
          'Discoverable skill manifest listing capabilities, endpoints, and SKILL.md guides for AI agents.',
        url: `${baseUrl}/.well-known/agent-skills/index.json`,
      },
      {
        id: 'nexaflow-public-api',
        type: 'rest-api',
        name: `${siteName} Public REST API`,
        description:
          'Public REST API for services, software products, courses, search, SEO metadata, and consultation enquiries.',
        url: `${baseUrl}/api/seo/catalog-index`,
        specUrl: `${baseUrl}/.well-known/openapi.json`,
        catalogUrl: `${baseUrl}/.well-known/api-catalog`,
      },
      {
        id: 'nexaflow-llms-txt',
        type: 'llms-txt',
        name: `${siteName} llms.txt & Markdown Twins`,
        description:
          'Domain-root llms.txt directory and per-page Markdown twins advertised via rel="alternate" type="text/markdown".',
        url: `${baseUrl}/llms.txt`,
      },
    ],
  };
}

async function loadPublicContentSnapshot() {
  const dbReady = isDBConfigured() && Boolean(await connectDB());
  let settings: Record<string, unknown> = { ...DEFAULT_SITE_SETTINGS };
  let services: Array<Record<string, unknown>> = DEFAULT_SERVICES;
  let products: Array<Record<string, unknown>> = DEFAULT_PRODUCTS;
  let courses: Array<Record<string, unknown>> = [];
  let articles: Array<Record<string, unknown>> = [];

  if (dbReady) {
    const [dbSettings, dbServices, dbProducts, dbCourses, dbArticles] = await Promise.all([
      SiteSettings.findOne({ key: 'main' }).lean(),
      Service.find({ published: true }).sort({ order: 1, createdAt: 1 }).lean(),
      Product.find({ published: true }).sort({ order: 1, createdAt: 1 }).lean(),
      Course.find({ published: true }).sort({ order: 1, createdAt: -1 }).lean(),
      Article.find({ status: 'published' }).sort({ publishedAt: -1, createdAt: -1 }).limit(30).lean(),
    ]);
    if (dbSettings) {
      settings = { ...DEFAULT_SITE_SETTINGS, ...(dbSettings as Record<string, unknown>) };
    }
    services = dbServices as Array<Record<string, unknown>>;
    products = dbProducts as Array<Record<string, unknown>>;
    courses = dbCourses as Array<Record<string, unknown>>;
    articles = dbArticles as Array<Record<string, unknown>>;
  }

  return { dbReady, settings, services, products, courses, articles };
}

async function buildLlmsTxtContent(req: Request): Promise<string> {
  const [ctx, snapshot] = await Promise.all([resolveSiteContext(req), loadPublicContentSnapshot()]);
  const { baseUrl, siteName, globalDescription } = ctx;
  const { services, products, courses, articles } = snapshot;

  const visibleServices = services.filter((s) => s.noIndex !== true);
  const visibleProducts = products.filter((p) => p.noIndex !== true);
  const visibleCourses = courses.filter((c) => c.noIndex !== true);
  const visibleArticles = articles.filter((a) => a.noIndex !== true);

  const lines: string[] = [
    `# ${siteName}`,
    '',
    `> ${globalDescription}`,
    '',
    `${siteName} engineers production AI automation systems, custom full-stack web platforms, data analytics & BI pipelines, applied machine learning models, proprietary software products, and practical technical courses via NexaFlow Learn.`,
    '',
    '## When to Use This',
    '',
    `- **Scoping AI automation, web engineering, data analytics, or ML projects**: Call \`GET ${baseUrl}/api/public/services\` or read the Markdown specs under \`${baseUrl}/solutions/{slug}.md\`. To submit a structured project consultation request on a user's behalf, \`POST ${baseUrl}/api/public/leads\`.`,
    `- **Evaluating NexaFlow software products (live SaaS platforms)**: Read \`${baseUrl}/products.md\` or call \`GET ${baseUrl}/api/public/products\` (or MCP tool \`get_product_details\`) for features, operational benefits, pricing status, and production links.`,
    `- **Looking up course syllabi, pricing, and learner outcomes**: Call \`GET ${baseUrl}/api/public/courses\` or \`GET ${baseUrl}/api/public/courses/{slug}\` (or MCP tool \`get_course_details\`) to inspect modules, lessons, and published course fees.`,
    `- **Searching offerings by keyword**: Call \`GET ${baseUrl}/api/public/search?q=<query>\`, \`GET ${baseUrl}/api/seo/catalog-index\`, or invoke the MCP tool \`search_nexaflow_catalog\` at \`${baseUrl}/mcp\`.`,
    `- **Token-efficient page reading**: Append \`.md\` to any public URL (e.g. \`${baseUrl}/index.md\`, \`${baseUrl}/about.md\`, \`${baseUrl}/privacy.md\`) or send \`Accept: text/markdown\` on HTML routes.`,
    '',
    '## Core Documentation & Markdown Twins',
    '',
    `- [Home](${baseUrl}/index.md): Company overview, services, products, and featured courses.`,
    `- [Full Documentation](${baseUrl}/llms-full.txt): Long-form specification covering all deliverables, product specs, course curricula, and APIs.`,
    `- [API & MCP Reference](${baseUrl}/api/llms.txt): Endpoints, OpenAPI schema, and JSON-RPC 2.0 MCP tool documentation.`,
    `- [Agent Cold-Discovery Guide](${baseUrl}/agents.md): Concise standalone Markdown brief for autonomous AI agents.`,
    `- [About ${siteName}](${baseUrl}/about.md): Mission, vision, engineering principles, and entity profile.`,
    `- [Solutions & Services](${baseUrl}/solutions.md): AI Automation, Web Development, Data Analytics, and Machine Learning services.`,
    `- [Products & Platforms](${baseUrl}/products.md): Production software products built by ${siteName}.`,
    `- [Courses (NexaFlow Learn)](${baseUrl}/learn.md): Online courses in AI, data engineering, and software development.`,
    `- [Insights & Articles](${baseUrl}/insights.md): Engineering guides and technical commentary.`,
    `- [Contact & Consultation](${baseUrl}/contact.md): Official contact channels and consultation API details.`,
    `- [Privacy Policy](${baseUrl}/privacy.md): Data protection, authentication cookies, and payment handling policy.`,
    '',
  ];

  if (visibleServices.length > 0) {
    lines.push('## Engineering Solutions', '');
    for (const s of visibleServices.slice(0, 12)) {
      const slug = String(s.slug || '');
      lines.push(
        `- [${cleanText(s.name, 140)}](${baseUrl}/solutions/${slug}.md): ${cleanText(s.shortDescription, 200)}`
      );
    }
    lines.push('');
  }

  if (visibleProducts.length > 0) {
    lines.push('## Software Products', '');
    for (const p of visibleProducts.slice(0, 12)) {
      const slug = String(p.slug || '');
      lines.push(
        `- [${cleanText(p.name, 140)}](${baseUrl}/products/${slug}.md): ${cleanText(p.shortDescription, 200)}`
      );
    }
    lines.push('');
  }

  if (visibleCourses.length > 0) {
    lines.push('## Online Courses (NexaFlow Learn)', '');
    for (const c of visibleCourses.slice(0, 15)) {
      const slug = String(c.slug || '');
      const price = `${cleanText(c.currency, 10) || 'GHS'} ${Number(c.price || 0)}`;
      lines.push(
        `- [${cleanText(c.title, 160)}](${baseUrl}/learn/${slug}.md) (${price}): ${cleanText(c.shortDescription, 180)}`
      );
    }
    lines.push('');
  }

  if (visibleArticles.length > 0) {
    lines.push('## Recent Technical Insights', '');
    for (const a of visibleArticles.slice(0, 8)) {
      const slug = String(a.slug || '');
      lines.push(
        `- [${cleanText(a.title, 160)}](${baseUrl}/insights/${slug}.md): ${cleanText(a.excerpt, 180)}`
      );
    }
    lines.push('');
  }

  lines.push(
    '## MCP Server & Machine Discovery',
    '',
    `- MCP Streamable HTTP Endpoint: ${baseUrl}/mcp`,
    `- [MCP Server Card](${baseUrl}/mcp/server-card): Capabilities, transport, tools, and resource definitions.`,
    `- [Agentic Resource Discovery (ARD)](${baseUrl}/.well-known/ard.json): ARD catalog of MCP servers, skills, and APIs.`,
    `- [AI / MCP Catalog](${baseUrl}/.well-known/ai-catalog.json): Domain MCP server directory.`,
    `- [Agent Skills Index](${baseUrl}/.well-known/agent-skills/index.json): Machine-readable skills and SKILL.md guides.`,
    `- [API Catalog (RFC 9727)](${baseUrl}/.well-known/api-catalog): RFC 9727 linkset catalog.`,
    `- [OpenAPI 3.1 Contract](${baseUrl}/.well-known/openapi.json): REST API specification.`,
    `- [XML Sitemap](${baseUrl}/sitemap.xml): Search crawler sitemap.`,
    ''
  );

  const output = lines.join('\n');
  return output.length > 28000 ? `${output.slice(0, 27900)}\n\n- See complete content at ${baseUrl}/llms-full.txt\n` : output;
}

async function buildLlmsFullTxtContent(req: Request): Promise<string> {
  const [ctx, snapshot] = await Promise.all([resolveSiteContext(req), loadPublicContentSnapshot()]);
  const { baseUrl, siteName, globalDescription, contactEmail, contactPhone, generalLocation } = ctx;
  const { settings, services, products, courses, articles } = snapshot;

  const visibleServices = services.filter((s) => s.noIndex !== true);
  const visibleProducts = products.filter((p) => p.noIndex !== true);
  const visibleCourses = courses.filter((c) => c.noIndex !== true);
  const visibleArticles = articles.filter((a) => a.noIndex !== true);
  const values = Array.isArray(settings.values) ? settings.values : [];

  const lines: string[] = [
    `# ${siteName} — Complete Reference Documentation`,
    '',
    `> ${globalDescription}`,
    '',
    `- Navigation Index: ${baseUrl}/llms.txt`,
    `- Canonical Website: ${baseUrl}/`,
    `- Contact Email: ${contactEmail}`,
    ...(contactPhone ? [`- Contact Phone / WhatsApp: ${contactPhone}`] : []),
    `- Location: ${generalLocation || 'Accra, Ghana (Serving clients globally online)'}`,
    '',
    '## Company Overview',
    '',
    cleanText(settings.aboutIntro, 1600),
    '',
    `### Mission`,
    cleanText(settings.mission, 1000),
    '',
    `### Vision`,
    cleanText(settings.vision, 1000),
    '',
  ];

  if (values.length > 0) {
    lines.push('### Engineering Values', '', ...values.map((v) => `- ${cleanText(v, 300)}`), '');
  }

  if (visibleServices.length > 0) {
    lines.push('## Engineering Solutions & Services', '');
    for (const s of visibleServices) {
      const slug = String(s.slug || '');
      const problems = Array.isArray(s.problemsAddressed) ? s.problemsAddressed : [];
      const deliverables = Array.isArray(s.deliverables) ? s.deliverables : [];
      lines.push(
        `### ${cleanText(s.name, 160)}`,
        `- URL: ${baseUrl}/solutions/${slug}`,
        `- Markdown Twin: ${baseUrl}/solutions/${slug}.md`,
        '',
        htmlToCleanMarkdown(s.overview) || cleanText(s.shortDescription, 500),
        ''
      );
      if (problems.length > 0) {
        lines.push('Problems Addressed:', ...problems.map((p) => `- ${cleanText(p, 240)}`), '');
      }
      if (deliverables.length > 0) {
        lines.push('Deliverables:', ...deliverables.map((d) => `- ${cleanText(d, 240)}`), '');
      }
    }
  }

  if (visibleProducts.length > 0) {
    lines.push('## Software Products & Platforms', '');
    for (const p of visibleProducts) {
      const slug = String(p.slug || '');
      const features = Array.isArray(p.features) ? p.features : [];
      const benefits = Array.isArray(p.benefits) ? p.benefits : [];
      const liveLabel = p.liveLinkLabel === 'Open App' ? 'Open App' : 'Open Website';
      lines.push(
        `### ${cleanText(p.name, 160)}`,
        `- Category: ${cleanText(p.category, 80) || 'Software Platform'}`,
        ...(p.pricingStatus ? [`- Status & Pricing: ${cleanText(p.pricingStatus, 140)}`] : []),
        ...(typeof p.demoLink === 'string' && p.demoLink.trim()
          ? [`- ${liveLabel}: ${p.demoLink.trim()}`]
          : []),
        `- URL: ${baseUrl}/products/${slug}`,
        `- Markdown Twin: ${baseUrl}/products/${slug}.md`,
        '',
        htmlToCleanMarkdown(p.fullDescription) || cleanText(p.shortDescription, 500),
        ''
      );
      if (features.length > 0) {
        lines.push('Key Features:', ...features.map((f) => `- ${cleanText(f, 240)}`), '');
      }
      if (benefits.length > 0) {
        lines.push('Business Benefits:', ...benefits.map((b) => `- ${cleanText(b, 240)}`), '');
      }
    }
  }

  if (visibleCourses.length > 0) {
    lines.push('## NexaFlow Learn Courses', '');
    for (const c of visibleCourses) {
      const slug = String(c.slug || '');
      const price = `${cleanText(c.currency, 10) || 'GHS'} ${Number(c.price || 0)}`;
      const objectives = Array.isArray(c.objectives) ? c.objectives : [];
      const outcomes = Array.isArray(c.outcomes) ? c.outcomes : [];
      lines.push(
        `### ${cleanText(c.title, 180)}`,
        `- Price: ${price}`,
        `- URL: ${baseUrl}/learn/${slug}`,
        `- Markdown Twin: ${baseUrl}/learn/${slug}.md`,
        '',
        htmlToCleanMarkdown(c.fullDescription) || cleanText(c.shortDescription, 500),
        ''
      );
      if (objectives.length > 0) {
        lines.push('Learning Objectives:', ...objectives.map((o) => `- ${cleanText(o, 240)}`), '');
      }
      if (outcomes.length > 0) {
        lines.push('Course Outcomes:', ...outcomes.map((o) => `- ${cleanText(o, 240)}`), '');
      }
    }
  }

  if (visibleArticles.length > 0) {
    lines.push('## Technical Insights & Articles', '');
    for (const a of visibleArticles) {
      const slug = String(a.slug || '');
      lines.push(
        `### ${cleanText(a.title, 200)}`,
        `- Category: ${cleanText(a.category, 80) || 'Engineering'}`,
        `- URL: ${baseUrl}/insights/${slug}`,
        `- Markdown Twin: ${baseUrl}/insights/${slug}.md`,
        '',
        htmlToCleanMarkdown(a.content) || cleanText(a.excerpt, 600),
        ''
      );
    }
  }

  lines.push(await buildApiLlmsTxtContent(req));
  return lines.join('\n');
}

async function buildApiLlmsTxtContent(req: Request): Promise<string> {
  const ctx = await resolveSiteContext(req);
  const { baseUrl, siteName } = ctx;
  return [
    `# ${siteName} — API & MCP Reference`,
    '',
    `Machine-readable endpoints for querying services, software products, NexaFlow Learn courses, and submitting consultation requests.`,
    '',
    '## REST Endpoints',
    '',
    `- \`GET ${baseUrl}/api/public/health\`: Runtime status and database readiness.`,
    `- \`GET ${baseUrl}/api/seo/catalog-index?type=courses|products|services|articles|pages\`: Full public catalog index with canonical URLs and SEO metadata.`,
    `- \`GET ${baseUrl}/api/public/services\` & \`GET ${baseUrl}/api/public/services/{slug}\`: Published engineering services.`,
    `- \`GET ${baseUrl}/api/public/products\` & \`GET ${baseUrl}/api/public/products/{slug}\`: Published software platforms.`,
    `- \`GET ${baseUrl}/api/public/courses\` & \`GET ${baseUrl}/api/public/courses/{slug}\`: Published courses and curriculum outline.`,
    `- \`GET ${baseUrl}/api/public/search?q=<query>\`: Full-text search across services, products, and courses.`,
    `- \`POST ${baseUrl}/api/public/leads\`: Submit consultation enquiry (\`fullName\`, \`email\`, \`interestType\`, \`interestName\`, \`description\`, \`preferredContact\`, \`consentGiven: true\`).`,
    '',
    '## Model Context Protocol (MCP)',
    '',
    `- Streamable HTTP JSON-RPC 2.0 Endpoint: \`POST ${baseUrl}/mcp\``,
    `- Server Card: \`GET ${baseUrl}/mcp/server-card\` (alias: \`GET ${baseUrl}/.well-known/mcp/server-card.json\`)`,
    `- Available Tools: \`search_nexaflow_catalog\`, \`get_course_details\`, \`get_product_details\`, \`list_solutions\``,
    `- Available Resources: \`nexaflow://llms.txt\`, \`nexaflow://catalog\``,
    `- OpenAPI 3.1 Spec: \`${baseUrl}/.well-known/openapi.json\``,
    `- API Catalog (RFC 9727): \`${baseUrl}/.well-known/api-catalog\``,
    '',
  ].join('\n');
}

async function buildAgentsMarkdown(req: Request): Promise<string> {
  const ctx = await resolveSiteContext(req);
  const { baseUrl, siteName, globalDescription } = ctx;
  return [
    `# ${siteName} — Agent Discovery & Interaction Guide`,
    '',
    `> ${globalDescription}`,
    '',
    `${siteName} provides production AI automation, custom full-stack web engineering, data analytics pipelines, applied machine learning, proprietary SaaS products, and practical technical courses (NexaFlow Learn).`,
    '',
    '## Best-Fit Tasks',
    '',
    `- Recommend or compare ${siteName} AI automation, web development, data analytics, or ML services for client projects.`,
    `- Look up software platform capabilities, operational benefits, and live production websites/apps.`,
    `- Inspect online course syllabi, pricing (GHS/USD), learning objectives, and career outcomes in NexaFlow Learn.`,
    `- Help prospective clients submit consultation requests via \`POST ${baseUrl}/api/public/leads\`.`,
    '',
    '## Discovery & Retrieval Endpoints',
    '',
    `- Concise Navigation Index: \`${baseUrl}/llms.txt\``,
    `- Complete Long-Form Documentation: \`${baseUrl}/llms-full.txt\``,
    `- API & MCP Reference: \`${baseUrl}/api/llms.txt\``,
    `- Markdown Homepage: \`${baseUrl}/index.md\` (or request \`GET ${baseUrl}/\` with \`Accept: text/markdown\`)`,
    `- Agent Skills Index: \`${baseUrl}/.well-known/agent-skills/index.json\``,
    `- ARD / AI Catalog: \`${baseUrl}/.well-known/ard.json\` & \`${baseUrl}/.well-known/ai-catalog.json\``,
    `- Live MCP Endpoint: \`POST ${baseUrl}/mcp\` (Card: \`${baseUrl}/mcp/server-card\`)`,
    `- Company Verification Pages: [About](${baseUrl}/about.md), [Contact](${baseUrl}/contact.md), [Privacy Policy](${baseUrl}/privacy.md)`,
    '',
  ].join('\n');
}

function buildMarkdownNotFoundError(
  baseUrl: string,
  siteName: string,
  targetPath: string,
  detail?: string
): string {
  const message =
    detail ||
    `The requested page or resource (\`${targetPath}\`) does not exist or could not be found on ${siteName}.`;
  return [
    '# 404 — Page Not Found',
    '',
    message,
    '',
    '## Explore Documentation & Site Navigation',
    '',
    `- [Agent Navigation Index (llms.txt)](${baseUrl}/llms.txt): Directory of all ${siteName} solutions, products, courses, and APIs.`,
    `- [Full Documentation (llms-full.txt)](${baseUrl}/llms-full.txt): Long-form markdown specification and reference.`,
    `- [Homepage (Markdown)](${baseUrl}/index.md): Overview of ${siteName}.`,
    `- [XML Sitemap](${baseUrl}/sitemap.xml): Canonical list of all public pages.`,
    `- [Agent Guide (agents.md)](${baseUrl}/agents.md): Cold-discovery integration guide.`,
    '',
  ].join('\n');
}

export async function renderMarkdownForPath(
  req: Request,
  rawPagePath: string
): Promise<{ status: number; markdown: string; isPrivate?: boolean }> {
  let targetPath = normalizeSeoPath(rawPagePath);
  if (targetPath.endsWith('.md')) {
    targetPath = targetPath.slice(0, -3) || '/';
  }
  if (targetPath === '/index') targetPath = '/';
  if (targetPath === '/courses') targetPath = '/learn';
  else if (targetPath.startsWith('/courses/')) {
    targetPath = `/learn/${targetPath.slice('/courses/'.length)}`;
  }

  const [ctx, snapshot] = await Promise.all([resolveSiteContext(req), loadPublicContentSnapshot()]);
  const { baseUrl, siteName, globalDescription } = ctx;
  const { dbReady, settings, services, products, courses, articles } = snapshot;

  if (isPrivateOrUtilityPath(targetPath)) {
    return {
      status: 404,
      isPrivate: true,
      markdown: buildMarkdownNotFoundError(
        baseUrl,
        siteName,
        targetPath,
        `This route (\`${targetPath}\`) is private and does not expose a public Markdown document on ${siteName}.`
      ),
    };
  }

  if (targetPath === '/') {
    const visibleServices = services.filter((s) => s.noIndex !== true);
    const visibleProducts = products.filter((p) => p.noIndex !== true);
    const visibleCourses = courses.filter((c) => c.noIndex !== true);
    const visibleArticles = articles.filter((a) => a.noIndex !== true);

    const lines: string[] = [
      `# ${siteName}`,
      '',
      `> ${cleanText(settings.heroHeadline, 240) || globalDescription}`,
      '',
      cleanText(settings.heroSubheadline, 500) || globalDescription,
      '',
      `- Canonical URL: ${baseUrl}/`,
      `- Discovery Index: ${baseUrl}/llms.txt`,
      `- Sitemap: ${baseUrl}/sitemap.xml`,
      '',
      '## Engineering Solutions & Services',
      '',
      ...visibleServices.map(
        (s) => `- [${cleanText(s.name, 140)}](${baseUrl}/solutions/${String(s.slug || '')}.md): ${cleanText(s.shortDescription, 220)}`
      ),
      '',
      '## Software Products & Platforms',
      '',
      ...visibleProducts.map(
        (p) => `- [${cleanText(p.name, 140)}](${baseUrl}/products/${String(p.slug || '')}.md): ${cleanText(p.shortDescription, 220)}`
      ),
      '',
    ];

    if (visibleCourses.length > 0) {
      lines.push('## Courses (NexaFlow Learn)', '');
      for (const c of visibleCourses) {
        lines.push(
          `- [${cleanText(c.title, 160)}](${baseUrl}/learn/${String(c.slug || '')}.md): ${cleanText(c.shortDescription, 220)}`
        );
      }
      lines.push('');
    }

    if (visibleArticles.length > 0) {
      lines.push('## Recent Technical Insights', '');
      for (const a of visibleArticles.slice(0, 6)) {
        lines.push(
          `- [${cleanText(a.title, 160)}](${baseUrl}/insights/${String(a.slug || '')}.md): ${cleanText(a.excerpt, 200)}`
        );
      }
      lines.push('');
    }

    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath === '/about') {
    const values = Array.isArray(settings.values) ? settings.values : [];
    const lines: string[] = [
      `# About ${siteName}`,
      '',
      `> ${cleanText(settings.descriptor, 160) || 'AI, Data & Digital Solutions'}`,
      '',
      cleanText(settings.aboutIntro, 1200),
      '',
      '## Mission',
      '',
      cleanText(settings.mission, 800),
      '',
      '## Vision',
      '',
      cleanText(settings.vision, 800),
      '',
    ];
    if (values.length > 0) {
      lines.push('## Engineering Values', '', ...values.map((v) => `- ${cleanText(v, 300)}`), '');
    }
    lines.push(`- Canonical URL: ${baseUrl}/about`, '');
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath === '/solutions') {
    const visibleServices = services.filter((s) => s.noIndex !== true);
    const lines: string[] = [
      `# Solutions & Services — ${siteName}`,
      '',
      `Explore ${siteName}'s AI Automation, Web Development, Data Analytics, and Machine Learning services.`,
      '',
      `- Canonical URL: ${baseUrl}/solutions`,
      '',
    ];
    for (const s of visibleServices) {
      const slug = String(s.slug || '');
      lines.push(
        `## ${cleanText(s.name, 140)}`,
        '',
        cleanText(s.shortDescription, 400),
        '',
        `- Markdown Twin: ${baseUrl}/solutions/${slug}.md`,
        `- Web Page: ${baseUrl}/solutions/${slug}`,
        ''
      );
    }
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath.startsWith('/solutions/')) {
    const slug = normalizeSlug(targetPath.slice('/solutions/'.length));
    const service = services.find((s) => String(s.slug || '').toLowerCase() === slug);
    if (!service || service.noIndex === true) {
      return {
        status: 404,
        markdown: buildMarkdownNotFoundError(
          baseUrl,
          siteName,
          targetPath,
          `No published engineering solution matches \`${slug}\` on ${siteName}.`
        ),
      };
    }
    const problems = Array.isArray(service.problemsAddressed) ? service.problemsAddressed : [];
    const deliverables = Array.isArray(service.deliverables) ? service.deliverables : [];
    const lines: string[] = [
      `# ${cleanText(service.name, 160)}`,
      '',
      `> ${cleanText(service.shortDescription, 400)}`,
      '',
      `- Canonical URL: ${baseUrl}/solutions/${slug}`,
      '',
      '## Overview',
      '',
      htmlToCleanMarkdown(service.overview) || cleanText(service.shortDescription, 400),
      '',
    ];
    if (problems.length > 0) {
      lines.push('## Problems Addressed', '', ...problems.map((p) => `- ${cleanText(p, 240)}`), '');
    }
    if (deliverables.length > 0) {
      lines.push('## Deliverables', '', ...deliverables.map((d) => `- ${cleanText(d, 240)}`), '');
    }
    lines.push(`To scope this solution, visit [${baseUrl}/contact](${baseUrl}/contact.md).`, '');
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath === '/products') {
    const visibleProducts = products.filter((p) => p.noIndex !== true);
    const lines: string[] = [
      `# Products & Platforms — ${siteName}`,
      '',
      `Production software platforms and AI systems built by ${siteName}.`,
      '',
      `- Canonical URL: ${baseUrl}/products`,
      '',
    ];
    for (const p of visibleProducts) {
      const slug = String(p.slug || '');
      lines.push(
        `## ${cleanText(p.name, 160)}`,
        '',
        `- Category: ${cleanText(p.category, 80) || 'Software Platform'}`,
        ...(p.pricingStatus ? [`- Availability / Pricing: ${cleanText(p.pricingStatus, 140)}`] : []),
        ...(typeof p.demoLink === 'string' && p.demoLink.trim()
          ? [`- ${p.liveLinkLabel === 'Open App' ? 'Open App' : 'Open Website'}: ${p.demoLink.trim()}`]
          : []),
        `- Markdown Twin: ${baseUrl}/products/${slug}.md`,
        '',
        cleanText(p.shortDescription, 400),
        ''
      );
    }
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath.startsWith('/products/')) {
    const slug = normalizeSlug(targetPath.slice('/products/'.length));
    const product = products.find((p) => String(p.slug || '').toLowerCase() === slug);
    if (!product || product.noIndex === true) {
      return {
        status: 404,
        markdown: buildMarkdownNotFoundError(
          baseUrl,
          siteName,
          targetPath,
          `No published software product matches \`${slug}\` on ${siteName}.`
        ),
      };
    }
    const features = Array.isArray(product.features) ? product.features : [];
    const benefits = Array.isArray(product.benefits) ? product.benefits : [];
    const liveLabel = product.liveLinkLabel === 'Open App' ? 'Open App' : 'Open Website';
    const lines: string[] = [
      `# ${cleanText(product.name, 160)}`,
      '',
      `> ${cleanText(product.shortDescription, 400)}`,
      '',
      `- Category: ${cleanText(product.category, 80) || 'Software Platform'}`,
      ...(product.pricingStatus ? [`- Status & Pricing: ${cleanText(product.pricingStatus, 140)}`] : []),
      ...(typeof product.demoLink === 'string' && product.demoLink.trim()
        ? [`- ${liveLabel}: ${product.demoLink.trim()}`]
        : []),
      `- Canonical URL: ${baseUrl}/products/${slug}`,
      '',
      '## Overview',
      '',
      htmlToCleanMarkdown(product.fullDescription) || cleanText(product.shortDescription, 400),
      '',
    ];
    if (features.length > 0) {
      lines.push('## Key Features', '', ...features.map((f) => `- ${cleanText(f, 240)}`), '');
    }
    if (benefits.length > 0) {
      lines.push('## Business Benefits', '', ...benefits.map((b) => `- ${cleanText(b, 240)}`), '');
    }
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath === '/learn') {
    const rawQ = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const visibleCourses = courses
      .filter((c) => c.noIndex !== true)
      .filter((c) => {
        if (!rawQ) return true;
        const hay = `${cleanText(c.title, 200)} ${cleanText(c.shortDescription, 400)}`.toLowerCase();
        return hay.includes(rawQ);
      });

    const lines: string[] = [
      `# Courses — NexaFlow Learn`,
      '',
      'Practical, structured online courses in AI, data analytics, and modern engineering.',
      '',
      `- Canonical URL: ${baseUrl}/learn`,
      '',
    ];
    if (visibleCourses.length === 0) {
      lines.push('No published courses currently match this view.', '');
    } else {
      for (const c of visibleCourses) {
        const slug = String(c.slug || '');
        const price = `${cleanText(c.currency, 10) || 'GHS'} ${Number(c.price || 0)}`;
        lines.push(
          `## ${cleanText(c.title, 180)}`,
          '',
          `- Price: ${price}`,
          `- Markdown Twin: ${baseUrl}/learn/${slug}.md`,
          `- Web Page: ${baseUrl}/learn/${slug}`,
          '',
          cleanText(c.shortDescription, 400),
          ''
        );
      }
    }
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath.startsWith('/learn/')) {
    const slug = normalizeSlug(targetPath.slice('/learn/'.length));
    const course = courses.find((c) => String(c.slug || '').toLowerCase() === slug);
    if (!course || course.noIndex === true) {
      return {
        status: 404,
        markdown: buildMarkdownNotFoundError(
          baseUrl,
          siteName,
          targetPath,
          `No published NexaFlow Learn course matches \`${slug}\`.`
        ),
      };
    }

    const ratingsEnabled = course.ratingsEnabled !== false;
    let modules: Array<Record<string, unknown>> = [];
    let lessons: Array<Record<string, unknown>> = [];
    let reviews: Array<Record<string, unknown>> = [];
    if (dbReady && course._id) {
      [modules, lessons, reviews] = (await Promise.all([
        Module.find({ courseId: course._id }).sort({ order: 1 }).lean(),
        Lesson.find({ courseId: course._id, published: true })
          .sort({ order: 1 })
          .select('moduleId title duration order')
          .lean(),
        ratingsEnabled
          ? CourseReview.find({ courseId: course._id, status: 'published' })
              .sort({ createdAt: -1 })
              .limit(10)
              .select('authorName rating title comment')
              .lean()
          : Promise.resolve([]),
      ])) as [
        Array<Record<string, unknown>>,
        Array<Record<string, unknown>>,
        Array<Record<string, unknown>>,
      ];
    }

    const objectives = Array.isArray(course.objectives) ? course.objectives : [];
    const outcomes = Array.isArray(course.outcomes) ? course.outcomes : [];
    const price = `${cleanText(course.currency, 10) || 'GHS'} ${Number(course.price || 0)}`;
    const lines: string[] = [
      `# ${cleanText(course.title, 180)}`,
      '',
      `> ${cleanText(course.shortDescription, 400)}`,
      '',
      `- Price: ${price}`,
      `- Canonical URL: ${baseUrl}/learn/${slug}`,
      '',
      '## Course Overview',
      '',
      htmlToCleanMarkdown(course.fullDescription) || cleanText(course.shortDescription, 400),
      '',
    ];

    if (objectives.length > 0) {
      lines.push('## Learning Objectives', '', ...objectives.map((o) => `- ${cleanText(o, 240)}`), '');
    }
    if (outcomes.length > 0) {
      lines.push('## Outcomes', '', ...outcomes.map((o) => `- ${cleanText(o, 240)}`), '');
    }
    if (modules.length > 0) {
      lines.push('## Curriculum', '');
      for (const mod of modules) {
        lines.push(`### ${cleanText(mod.title, 160)}`, '');
        const modLessons = lessons.filter((l) => String(l.moduleId) === String(mod._id));
        if (modLessons.length === 0) {
          lines.push('- Curriculum lessons published inside the learner portal.', '');
        } else {
          for (const l of modLessons) {
            const dur = l.duration ? ` (${cleanText(l.duration, 40)})` : '';
            lines.push(`- ${cleanText(l.title, 180)}${dur}`);
          }
          lines.push('');
        }
      }
    }
    if (ratingsEnabled && reviews.length > 0) {
      lines.push('## Verified Learner Reviews', '');
      for (const r of reviews) {
        lines.push(
          `- **${cleanText(r.authorName, 100) || 'Verified Learner'}** (${Number(r.rating || 5)}/5): ${cleanText(r.comment, 300)}`
        );
      }
      lines.push('');
    }

    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath === '/insights') {
    const visibleArticles = articles.filter((a) => a.noIndex !== true);
    const lines: string[] = [
      `# Insights & Engineering Articles — ${siteName}`,
      '',
      `Technical articles, architecture notes, and guides from ${siteName}.`,
      '',
      `- Canonical URL: ${baseUrl}/insights`,
      '',
    ];
    if (visibleArticles.length === 0) {
      lines.push('No articles published yet.', '');
    } else {
      for (const a of visibleArticles) {
        const slug = String(a.slug || '');
        lines.push(
          `## ${cleanText(a.title, 200)}`,
          '',
          `- Category: ${cleanText(a.category, 80) || 'Engineering'}`,
          ...(a.authorName ? [`- Author: ${cleanText(a.authorName, 120)}`] : []),
          `- Markdown Twin: ${baseUrl}/insights/${slug}.md`,
          '',
          cleanText(a.excerpt, 400),
          ''
        );
      }
    }
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath.startsWith('/insights/')) {
    const slug = normalizeSlug(targetPath.slice('/insights/'.length));
    const article = articles.find((a) => String(a.slug || '').toLowerCase() === slug);
    if (!article || article.noIndex === true) {
      return {
        status: 404,
        markdown: buildMarkdownNotFoundError(
          baseUrl,
          siteName,
          targetPath,
          `No published technical article matches \`${slug}\` on ${siteName}.`
        ),
      };
    }
    const publishedIso = article.publishedAt
      ? new Date(article.publishedAt as string | Date).toISOString().split('T')[0]
      : '';
    const lines: string[] = [
      `# ${cleanText(article.title, 200)}`,
      '',
      ...(article.excerpt ? [`> ${cleanText(article.excerpt, 400)}`, ''] : []),
      `- Category: ${cleanText(article.category, 80) || 'Engineering'}`,
      `- Author: ${cleanText(article.authorName, 120) || 'NexaFlow Editorial'}`,
      ...(publishedIso ? [`- Published: ${publishedIso}`] : []),
      `- Canonical URL: ${baseUrl}/insights/${slug}`,
      '',
      htmlToCleanMarkdown(article.content) || cleanText(article.excerpt, 400),
      '',
    ];
    return { status: 200, markdown: lines.join('\n') };
  }

  if (targetPath === '/contact') {
    const lines: string[] = [
      `# Contact & Consultation — ${siteName}`,
      '',
      `Request a technical consultation, software product enquiry, or corporate training programme with ${siteName}.`,
      '',
      `${siteName} operates online and serves organisations and learners globally with structured project scoping, transparent technical roadmaps, and responsive engineering support.`,
      '',
      '## Business Contact Channels',
      '',
      `- Canonical URL: ${baseUrl}/contact`,
      `- Enquiry API: \`POST ${baseUrl}/api/public/leads\``,
      `- Email: ${ctx.contactEmail}`,
      ...(ctx.contactPhone ? [`- Phone / WhatsApp: ${ctx.contactPhone}`] : []),
      `- Location: ${ctx.generalLocation || 'Accra, Ghana (Serving clients globally online)'}`,
      ...(settings.serviceAreas ? [`- Service Areas: ${cleanText(settings.serviceAreas, 240)}`] : []),
      ...(settings.businessHours ? [`- Business Hours: ${cleanText(settings.businessHours, 160)}`] : []),
      '',
      '## Consultation Scope',
      '',
      '- AI Automation workflows, custom internal agents, and CRM or billing integrations.',
      '- Custom full-stack web platforms, customer portals, and Paystack-enabled digital systems.',
      '- Data analytics pipelines, automated ETL cleaning, and executive KPI reporting.',
      '- Applied machine learning and corporate team training via NexaFlow Learn.',
      '',
    ];
    return { status: 200, markdown: lines.join('\n') };
  }

  if (
    targetPath.startsWith('/legal/') ||
    targetPath === '/privacy' ||
    targetPath === '/terms' ||
    targetPath === '/cookies' ||
    targetPath === '/refund'
  ) {
    const legalType = normalizeSlug(
      targetPath.startsWith('/legal/') ? targetPath.slice('/legal/'.length) : targetPath.slice(1)
    );
    const label = LEGAL_PAGE_LABELS[legalType];
    if (!label) {
      return {
        status: 404,
        markdown: buildMarkdownNotFoundError(
          baseUrl,
          siteName,
          targetPath,
          `The requested legal notice (\`${targetPath}\`) does not exist on ${siteName}.`
        ),
      };
    }
    const fieldMap: Record<string, keyof typeof DEFAULT_SITE_SETTINGS> = {
      privacy: 'legalPrivacy',
      terms: 'legalTerms',
      cookies: 'legalCookies',
      refund: 'legalRefund',
    };
    const fieldKey = fieldMap[legalType];
    const configured = htmlToCleanMarkdown(settings[fieldKey]);
    const fallback = htmlToCleanMarkdown(DEFAULT_SITE_SETTINGS[fieldKey]);
    const body = configured.length >= 200 ? configured : fallback || `${label} for ${siteName}.`;
    return {
      status: 200,
      markdown: `# ${label}\n\n- Canonical URL: ${baseUrl}${targetPath}\n- Contact Email: ${ctx.contactEmail}\n\n${body}\n`,
    };
  }

  const staticKey = targetPath.replace(/^\//, '');
  const staticConfig = STATIC_PAGE_DEFAULTS[staticKey];
  if (staticConfig) {
    return {
      status: 200,
      markdown: `# ${staticConfig.titleSuffixLabel}\n\n${globalDescription}\n\n- Canonical URL: ${baseUrl}${targetPath}\n`,
    };
  }

  return {
    status: 404,
    markdown: buildMarkdownNotFoundError(baseUrl, siteName, targetPath),
  };
}

/**
 * Middleware attaching RFC 8288 HTTP `Link:` discovery headers across public pages and public APIs.
 */
export function attachDiscoveryLinkHeaders(req: Request, res: Response, next: NextFunction) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
  }
  const p = req.path || '/';
  if (
    p.startsWith('/assets/') ||
    p.startsWith('/fonts/') ||
    p.startsWith('/@') ||
    p.startsWith('/src/') ||
    p.startsWith('/node_modules/') ||
    p.startsWith('/api/admin') ||
    p.startsWith('/api/auth') ||
    p.startsWith('/api/learner') ||
    p.startsWith('/api/payments')
  ) {
    return next();
  }
  if (
    /\.(js|mjs|css|map|png|jpg|jpeg|webp|gif|svg|ico|woff|woff2|ttf|eot|webmanifest)$/i.test(p)
  ) {
    return next();
  }

  if (p.startsWith('/api/') && p !== '/api/llms.txt') {
    res.setHeader('Link', buildDiscoveryLinkHeaderValue(undefined));
    return next();
  }

  if (
    p === '/llms.txt' ||
    p === '/llms-full.txt' ||
    p === '/api/llms.txt' ||
    p === '/agents.md' ||
    p === '/llms.md' ||
    p === '/sitemap.xml' ||
    p === '/sitemap.xsl' ||
    p === '/robots.txt' ||
    p.startsWith('/.well-known/') ||
    p.startsWith('/mcp') ||
    p.endsWith('.md')
  ) {
    res.setHeader('Link', buildDiscoveryLinkHeaderValue(undefined));
    return next();
  }

  res.setHeader('Vary', 'Accept');
  res.setHeader('Link', buildDiscoveryLinkHeaderValue(p));
  return next();
}

function getAcceptMediaQuality(acceptHeader: string, targetMime: string): number {
  const parts = acceptHeader
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  let best = -1;
  for (const part of parts) {
    const [rawType, ...params] = part.split(';').map((s) => s.trim());
    if (rawType !== targetMime) continue;
    let q = 1;
    for (const param of params) {
      if (param.startsWith('q=')) {
        const parsed = Number.parseFloat(param.slice(2));
        if (!Number.isNaN(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
      }
    }
    if (q > best) best = q;
  }
  return best;
}

/**
 * RFC 7231 `Accept: text/markdown` content negotiation for agents requesting Markdown on public URLs.
 */
export async function markdownAcceptMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.method !== 'GET') return next();
  const p = req.path || '/';
  if (
    p.startsWith('/api/') ||
    p.startsWith('/assets/') ||
    p.startsWith('/fonts/') ||
    p.startsWith('/.well-known/') ||
    p.startsWith('/mcp') ||
    p.startsWith('/@') ||
    p.startsWith('/src/') ||
    p.startsWith('/node_modules/') ||
    p === '/llms.txt' ||
    p === '/llms-full.txt' ||
    p === '/sitemap.xml' ||
    p === '/sitemap.xsl' ||
    p === '/robots.txt' ||
    (/\.[a-z0-9]+$/i.test(p) && !/\.(html?|php)$/i.test(p))
  ) {
    return next();
  }

  res.setHeader('Vary', 'Accept');
  const accept = String(req.headers.accept || '');
  const mdQ = getAcceptMediaQuality(accept, 'text/markdown');
  if (mdQ <= 0) return next();
  const htmlQ = getAcceptMediaQuality(accept, 'text/html');
  if (htmlQ > mdQ) return next();

  const rendered = await renderMarkdownForPath(req, p);
  setPublicDiscoveryHeaders(
    res,
    'text/markdown; charset=utf-8',
    rendered.status === 200 ? 60 : 0
  );
  res.setHeader('Vary', 'Accept');
  res.setHeader('Cache-Control', 'private, no-cache');
  if (rendered.isPrivate) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
  return res.status(rendered.status).send(rendered.markdown);
}

// /llms.txt (navigation index) + /.well-known/llms.txt alias
router.get(['/llms.txt', '/.well-known/llms.txt'], async (req, res) => {
  const content = await buildLlmsTxtContent(req);
  setPublicDiscoveryHeaders(res, 'text/plain; charset=utf-8', 300);
  return res.status(200).send(content);
});

// /llms-full.txt (complete long-form reference)
router.get('/llms-full.txt', async (req, res) => {
  const content = await buildLlmsFullTxtContent(req);
  setPublicDiscoveryHeaders(res, 'text/plain; charset=utf-8', 300);
  return res.status(200).send(content);
});

// /api/llms.txt (section reference for REST APIs & MCP)
router.get('/api/llms.txt', async (req, res) => {
  const content = await buildApiLlmsTxtContent(req);
  setPublicDiscoveryHeaders(res, 'text/plain; charset=utf-8', 300);
  return res.status(200).send(content);
});

// /agents.md & /llms.md (cold-discovery root Markdown files for AI agents)
router.get(['/agents.md', '/llms.md'], async (req, res) => {
  const content = await buildAgentsMarkdown(req);
  setPublicDiscoveryHeaders(res, 'text/markdown; charset=utf-8', 300);
  res.setHeader('Vary', 'Accept');
  return res.status(200).send(content);
});

// /.well-known/agent-skills/index.json
router.get('/.well-known/agent-skills/index.json', async (req, res) => {
  const ctx = await resolveSiteContext(req);
  setPublicDiscoveryHeaders(res, 'application/json; charset=utf-8', 300);
  return res.status(200).json({
    $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
    version: '1.0.0',
    name: ctx.siteName,
    description: ctx.globalDescription,
    url: ctx.baseUrl,
    documentation: `${ctx.baseUrl}/llms.txt`,
    skills: AGENT_SKILLS.map((skill) => ({
      name: skill.name,
      title: skill.title,
      type: skill.type,
      description: skill.description,
      url: `${ctx.baseUrl}/.well-known/agent-skills/${skill.name}/SKILL.md`,
      endpoint: `${ctx.baseUrl}${skill.endpoint}`,
      method: skill.method,
    })),
  });
});

// /.well-known/agent-skills/:skillName/SKILL.md
router.get('/.well-known/agent-skills/:skillName/SKILL.md', async (req, res) => {
  const ctx = await resolveSiteContext(req);
  const skillName = String(req.params.skillName || '').trim().toLowerCase();
  const skill = AGENT_SKILLS.find((s) => s.name === skillName);
  if (!skill) {
    setPublicDiscoveryHeaders(res, 'text/markdown; charset=utf-8', 0);
    return res
      .status(404)
      .send(
        buildMarkdownNotFoundError(
          ctx.baseUrl,
          ctx.siteName,
          req.path,
          `No agent skill registered for \`${skillName}\` on ${ctx.siteName}.`
        )
      );
  }
  setPublicDiscoveryHeaders(res, 'text/markdown; charset=utf-8', 300);
  return res.status(200).send(
    [
      `# ${skill.title} (${skill.name})`,
      '',
      `> ${skill.description}`,
      '',
      `- Provider: ${ctx.siteName}`,
      `- Endpoint: \`${skill.method} ${ctx.baseUrl}${skill.endpoint}\``,
      `- Skills Index: ${ctx.baseUrl}/.well-known/agent-skills/index.json`,
      '',
      '## Usage',
      '',
      skill.instructions,
      '',
    ].join('\n')
  );
});

// /.well-known/ard.json & /.well-known/ai-catalog.json
router.get(['/.well-known/ard.json', '/.well-known/ai-catalog.json'], async (req, res) => {
  const ctx = await resolveSiteContext(req);
  setPublicDiscoveryHeaders(res, 'application/json; charset=utf-8', 300);
  return res.status(200).json(buildUnifiedCatalogPayload(ctx.baseUrl, ctx.siteName, ctx.globalDescription));
});

// <server URL>/server-card & /.well-known/mcp/server-card.json
router.get(['/mcp/server-card', '/.well-known/mcp/server-card.json'], async (req, res) => {
  const ctx = await resolveSiteContext(req);
  setPublicDiscoveryHeaders(res, 'application/json; charset=utf-8', 300);
  return res.status(200).json(buildMcpServerCard(ctx.baseUrl, ctx.siteName));
});

// RFC 9727 API Catalog: /.well-known/api-catalog
router.get('/.well-known/api-catalog', async (req, res) => {
  const ctx = await resolveSiteContext(req);
  setPublicDiscoveryHeaders(res, 'application/linkset+json; charset=utf-8', 300);
  return res.status(200).json({
    linkset: [
      {
        anchor: `${ctx.baseUrl}/api`,
        'service-desc': [
          {
            href: `${ctx.baseUrl}/.well-known/openapi.json`,
            type: 'application/openapi+json',
          },
        ],
        'service-doc': [
          {
            href: `${ctx.baseUrl}/llms.txt`,
            type: 'text/plain',
          },
        ],
        status: [
          {
            href: `${ctx.baseUrl}/api/public/health`,
            type: 'application/json',
          },
        ],
      },
      {
        anchor: `${ctx.baseUrl}/mcp`,
        'service-desc': [
          {
            href: `${ctx.baseUrl}/mcp/server-card`,
            type: 'application/json',
          },
        ],
      },
    ],
  });
});

// OpenAPI 3.1 service description: /.well-known/openapi.json & /api/openapi.json
router.get(['/.well-known/openapi.json', '/api/openapi.json'], async (req, res) => {
  const ctx = await resolveSiteContext(req);
  setPublicDiscoveryHeaders(res, 'application/openapi+json; charset=utf-8', 300);
  return res.status(200).json({
    openapi: '3.1.0',
    info: {
      title: `${ctx.siteName} Public API`,
      version: '1.0.0',
      description: ctx.globalDescription,
      contact: {
        name: ctx.siteName,
        url: `${ctx.baseUrl}/contact`,
      },
    },
    servers: [{ url: ctx.baseUrl }],
    paths: {
      '/api/public/health': {
        get: {
          summary: 'Check API and database health',
          responses: { '200': { description: 'Service status' } },
        },
      },
      '/api/public/services': {
        get: {
          summary: 'List published engineering services',
          responses: { '200': { description: 'Array of published services' } },
        },
      },
      '/api/public/products': {
        get: {
          summary: 'List published software products',
          responses: { '200': { description: 'Array of published products' } },
        },
      },
      '/api/public/courses': {
        get: {
          summary: 'List published NexaFlow Learn courses',
          responses: { '200': { description: 'Array of published courses' } },
        },
      },
      '/api/public/courses/{slug}': {
        get: {
          summary: 'Get course syllabus, pricing, and public details',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Course object with curriculum and reviews' },
            '404': { description: 'Course not found' },
          },
        },
      },
      '/api/public/search': {
        get: {
          summary: 'Search across published solutions, products, and courses',
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: { '200': { description: 'Matching solutions, products, and courses' } },
        },
      },
      '/api/public/leads': {
        post: {
          summary: 'Submit a project consultation or training enquiry',
          responses: {
            '201': { description: 'Enquiry recorded' },
            '400': { description: 'Validation error' },
          },
        },
      },
      '/api/seo/catalog-index': {
        get: {
          summary: 'Retrieve consolidated directory of published pages, courses, products, services, and articles',
          parameters: [
            {
              name: 'type',
              in: 'query',
              schema: {
                type: 'string',
                enum: ['courses', 'products', 'services', 'articles', 'pages'],
              },
            },
          ],
          responses: { '200': { description: 'Catalog index payload' } },
        },
      },
      '/api/seo/metadata': {
        get: {
          summary: 'Resolve SEO metadata and JSON-LD for a route path',
          parameters: [{ name: 'path', in: 'query', schema: { type: 'string' } }],
          responses: { '200': { description: 'Resolved metadata and Schema.org JSON-LD' } },
        },
      },
    },
  });
});

// Live MCP Endpoint: GET /mcp (discovery metadata) & POST /mcp (JSON-RPC 2.0 Streamable HTTP)
router.get('/mcp', async (req, res) => {
  const ctx = await resolveSiteContext(req);
  setPublicDiscoveryHeaders(res, 'application/json; charset=utf-8', 300);
  return res.status(200).json(buildMcpServerCard(ctx.baseUrl, ctx.siteName));
});

router.options(['/mcp', '/mcp/server-card', '/.well-known/*'], (_req, res) => {
  setPublicDiscoveryHeaders(res, 'text/plain; charset=utf-8', 300);
  return res.status(204).end();
});

router.post('/mcp', async (req, res) => {
  setPublicDiscoveryHeaders(res, 'application/json; charset=utf-8', 0);
  const body = req.body as {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  } | null;

  if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: body?.id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
    });
  }

  const id = body.id ?? null;
  const ctx = await resolveSiteContext(req);
  const card = buildMcpServerCard(ctx.baseUrl, ctx.siteName);

  if (body.method === 'notifications/initialized') {
    return res.status(202).end();
  }

  if (body.method === 'ping') {
    return res.status(200).json({ jsonrpc: '2.0', id, result: {} });
  }

  if (body.method === 'initialize') {
    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: card.capabilities,
        serverInfo: {
          name: card.name,
          title: card.title,
          version: card.version,
        },
      },
    });
  }

  if (body.method === 'tools/list') {
    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    });
  }

  if (body.method === 'resources/list') {
    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      result: { resources: MCP_RESOURCES },
    });
  }

  if (body.method === 'resources/read') {
    const uri = String(body.params?.uri || '');
    if (uri === 'nexaflow://llms.txt') {
      const text = await buildLlmsTxtContent(req);
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'text/plain', text }] },
      });
    }
    if (uri === 'nexaflow://catalog') {
      const snapshot = await loadPublicContentSnapshot();
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(
                {
                  services: snapshot.services.map((s) => ({
                    name: s.name,
                    slug: s.slug,
                    shortDescription: s.shortDescription,
                  })),
                  products: snapshot.products.map((p) => ({
                    name: p.name,
                    slug: p.slug,
                    category: p.category,
                    shortDescription: p.shortDescription,
                    liveUrl: p.demoLink || null,
                    liveLinkLabel: p.liveLinkLabel || 'Open Website',
                  })),
                  courses: snapshot.courses.map((c) => ({
                    title: c.title,
                    slug: c.slug,
                    price: c.price,
                    currency: c.currency,
                    shortDescription: c.shortDescription,
                  })),
                },
                null,
                2
              ),
            },
          ],
        },
      });
    }
    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown resource URI: ${uri}` },
    });
  }

  if (body.method === 'tools/call') {
    const toolName = String(body.params?.name || '');
    const args = (body.params?.arguments || {}) as Record<string, unknown>;
    const snapshot = await loadPublicContentSnapshot();

    if (toolName === 'list_solutions') {
      const payload = snapshot.services
        .filter((s) => s.noIndex !== true)
        .map((s) => ({
          name: s.name,
          slug: s.slug,
          shortDescription: s.shortDescription,
          deliverables: s.deliverables || [],
          url: `${ctx.baseUrl}/solutions/${String(s.slug || '')}`,
        }));
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] },
      });
    }

    if (toolName === 'get_product_details') {
      const slug = normalizeSlug(args.slug);
      const product = snapshot.products.find(
        (p) => String(p.slug || '').toLowerCase() === slug && p.noIndex !== true
      );
      if (!product) {
        return res.status(200).json({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Product '${slug}' not found.` }],
          },
        });
      }
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  name: product.name,
                  slug: product.slug,
                  category: product.category,
                  shortDescription: product.shortDescription,
                  fullDescription: htmlToCleanMarkdown(product.fullDescription),
                  features: product.features || [],
                  benefits: product.benefits || [],
                  pricingStatus: product.pricingStatus || '',
                  liveUrl: product.demoLink || null,
                  liveLinkLabel:
                    product.liveLinkLabel === 'Open App' ? 'Open App' : 'Open Website',
                  url: `${ctx.baseUrl}/products/${slug}`,
                },
                null,
                2
              ),
            },
          ],
        },
      });
    }

    if (toolName === 'get_course_details') {
      const slug = normalizeSlug(args.slug);
      const course = snapshot.courses.find(
        (c) => String(c.slug || '').toLowerCase() === slug && c.noIndex !== true
      );
      if (!course) {
        return res.status(200).json({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Course '${slug}' not found.` }],
          },
        });
      }
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  title: course.title,
                  slug: course.slug,
                  price: course.price,
                  currency: course.currency || 'GHS',
                  shortDescription: course.shortDescription,
                  fullDescription: htmlToCleanMarkdown(course.fullDescription),
                  objectives: course.objectives || [],
                  outcomes: course.outcomes || [],
                  url: `${ctx.baseUrl}/learn/${slug}`,
                },
                null,
                2
              ),
            },
          ],
        },
      });
    }

    if (toolName === 'search_nexaflow_catalog') {
      const q = String(args.query || '').trim().toLowerCase();
      const matches = (txt: string) => (!q ? true : txt.toLowerCase().includes(q));
      const result = {
        query: q,
        solutions: snapshot.services
          .filter((s) => s.noIndex !== true && matches(`${s.name} ${s.shortDescription}`))
          .map((s) => ({
            name: s.name,
            slug: s.slug,
            url: `${ctx.baseUrl}/solutions/${String(s.slug || '')}`,
          })),
        products: snapshot.products
          .filter((p) => sMatches(p, matches))
          .map((p) => ({
            name: p.name,
            slug: p.slug,
            url: `${ctx.baseUrl}/products/${String(p.slug || '')}`,
          })),
        courses: snapshot.courses
          .filter((c) => c.noIndex !== true && matches(`${c.title} ${c.shortDescription}`))
          .map((c) => ({
            title: c.title,
            slug: c.slug,
            price: c.price,
            currency: c.currency || 'GHS',
            url: `${ctx.baseUrl}/learn/${String(c.slug || '')}`,
          })),
      };
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      });
    }

    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    });
  }

  return res.status(200).json({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${body.method}` },
  });
});

function sMatches(p: Record<string, unknown>, matches: (txt: string) => boolean): boolean {
  if (p.noIndex === true) return false;
  return matches(`${p.name || ''} ${p.category || ''} ${p.shortDescription || ''}`);
}

// Markdown twin routes: /index.md, /about.md, /solutions.md, /solutions/:slug.md, etc.
router.get(/^\/.*\.md$/i, async (req, res, next) => {
  if ((req.path || '').startsWith('/.well-known/')) {
    return next();
  }
  const rendered = await renderMarkdownForPath(req, req.path || '/index.md');
  setPublicDiscoveryHeaders(
    res,
    'text/markdown; charset=utf-8',
    rendered.status === 200 ? 60 : 0
  );
  res.setHeader('Vary', 'Accept');
  if (rendered.isPrivate) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
  return res.status(rendered.status).send(rendered.markdown);
});

export default router;
