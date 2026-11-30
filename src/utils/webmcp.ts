export interface WebMcpToolSchema {
  type: 'object';
  properties: Record<
    string,
    {
      type: string;
      description?: string;
      enum?: string[];
    }
  >;
  required?: string[];
}

export interface WebMcpToolAnnotations {
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
}

export interface WebMcpToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: WebMcpToolSchema;
  annotations?: WebMcpToolAnnotations;
  execute: (
    args: Record<string, unknown>,
    client?: unknown
  ) => Promise<unknown> | unknown;
}

export interface WebMcpModelContext {
  registerTool: (tool: WebMcpToolDefinition) => unknown;
  unregisterTool?: (name: string) => void;
}

/**
 * Resolves the browser WebMCP ModelContext interface.
 * Prefers the proposed standard `document.modelContext` and uses
 * `navigator.modelContext` strictly as a trailing compatibility fallback.
 */
export function getWebMcpModelContext(
  doc: unknown = typeof document !== 'undefined' ? document : undefined,
  nav: unknown = typeof navigator !== 'undefined' ? navigator : undefined
): WebMcpModelContext | null {
  const docWithMcp = doc as { modelContext?: Partial<WebMcpModelContext> } | undefined;
  if (
    docWithMcp?.modelContext &&
    typeof docWithMcp.modelContext.registerTool === 'function'
  ) {
    return docWithMcp.modelContext as WebMcpModelContext;
  }

  const navWithMcp = nav as { modelContext?: Partial<WebMcpModelContext> } | undefined;
  if (
    navWithMcp?.modelContext &&
    typeof navWithMcp.modelContext.registerTool === 'function'
  ) {
    return navWithMcp.modelContext as WebMcpModelContext;
  }

  return null;
}

function asTextResult(payload: unknown) {
  return {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function buildNexaFlowWebMcpTools(options: {
  navigate: (to: string) => void;
  fetchImpl?: typeof fetch;
}): WebMcpToolDefinition[] {
  const fetchFn =
    options.fetchImpl ||
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  return [
    {
      name: 'search_nexaflow_catalog',
      title: 'Search NexaFlow Catalog',
      description:
        'Search published NexaFlow Technologies AI solutions, software products, and NexaFlow Learn courses by keyword.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keyword or phrase to search across solutions, products, and courses.',
          },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: async (args) => {
        const query = String(args?.query || '').trim();
        const url = `/api/public/search${query ? `?q=${encodeURIComponent(query)}` : ''}`;
        const res = await fetchFn(url);
        const data = await res.json().catch(() => ({ error: 'Failed to parse search response.' }));
        return asTextResult(data);
      },
    },
    {
      name: 'list_nexaflow_solutions',
      title: 'List Engineering Solutions',
      description:
        'List all published NexaFlow AI Automation, Web Development, Data Analytics, and Machine Learning services.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: async () => {
        const res = await fetchFn('/api/public/services');
        const data = await res.json().catch(() => ({ error: 'Failed to load solutions.' }));
        return asTextResult(data);
      },
    },
    {
      name: 'get_nexaflow_product',
      title: 'Get Software Product Details',
      description:
        'Retrieve features, benefits, pricing status, and live URL for a NexaFlow software product by slug.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: {
            type: 'string',
            description: 'URL slug of the software product (e.g. nexaday or gridmind-ai).',
          },
        },
        required: ['slug'],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: async (args) => {
        const slug = String(args?.slug || '')
          .trim()
          .toLowerCase();
        if (!slug) {
          return asTextResult({ error: 'A product slug is required.' });
        }
        const res = await fetchFn(`/api/public/products/${encodeURIComponent(slug)}`);
        const data = await res.json().catch(() => ({ error: 'Failed to load product.' }));
        return asTextResult(data);
      },
    },
    {
      name: 'get_nexaflow_course',
      title: 'Get NexaFlow Learn Course Details',
      description:
        'Retrieve syllabus modules, published lessons, price, and learning outcomes for a NexaFlow Learn course by slug.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: {
            type: 'string',
            description: 'URL slug of the NexaFlow Learn course.',
          },
        },
        required: ['slug'],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      execute: async (args) => {
        const slug = String(args?.slug || '')
          .trim()
          .toLowerCase();
        if (!slug) {
          return asTextResult({ error: 'A course slug is required.' });
        }
        const res = await fetchFn(`/api/public/courses/${encodeURIComponent(slug)}`);
        const data = await res.json().catch(() => ({ error: 'Failed to load course details.' }));
        return asTextResult(data);
      },
    },
    {
      name: 'navigate_nexaflow_page',
      title: 'Navigate Website Page',
      description:
        'Navigate the browser view to a NexaFlow Technologies page such as /solutions, /products, /learn, /about, /contact, or /privacy.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative route path starting with / (e.g. /solutions or /contact).',
          },
        },
        required: ['path'],
      },
      annotations: { readOnlyHint: false },
      execute: (args) => {
        const rawPath = String(args?.path || '/').trim();
        const safePath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
        options.navigate(safePath);
        return asTextResult({ navigatedTo: safePath });
      },
    },
    {
      name: 'submit_consultation_enquiry',
      title: 'Submit Project Consultation Enquiry',
      description:
        'Submit a structured project consultation, product, or training enquiry to NexaFlow Technologies.',
      inputSchema: {
        type: 'object',
        properties: {
          fullName: { type: 'string', description: 'Full name of the requester.' },
          email: { type: 'string', description: 'Contact email address.' },
          phone: { type: 'string', description: 'Optional phone or WhatsApp number.' },
          organization: { type: 'string', description: 'Optional company or organisation name.' },
          interestType: {
            type: 'string',
            description: 'Category of enquiry.',
            enum: ['service', 'product', 'training', 'general'],
          },
          interestName: {
            type: 'string',
            description: 'Specific service, product, or course of interest.',
          },
          description: {
            type: 'string',
            description: 'Project goals, scope, timeline, or enquiry details.',
          },
          preferredContact: {
            type: 'string',
            description: 'Preferred reply channel.',
            enum: ['Email', 'Phone', 'WhatsApp'],
          },
          consentGiven: {
            type: 'boolean',
            description: 'Must be true confirming consent for NexaFlow to reply to this enquiry.',
          },
        },
        required: ['fullName', 'email', 'description', 'consentGiven'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const payload = {
          fullName: String(args?.fullName || '').trim(),
          email: String(args?.email || '').trim(),
          phone: String(args?.phone || '').trim(),
          organization: String(args?.organization || '').trim(),
          interestType: String(args?.interestType || 'service').trim(),
          interestName: String(args?.interestName || 'General Consultation').trim(),
          description: String(args?.description || '').trim(),
          preferredContact: String(args?.preferredContact || 'Email').trim(),
          consentGiven: Boolean(args?.consentGiven),
        };
        const res = await fetchFn('/api/public/leads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({ error: 'Failed to submit enquiry.' }));
        return asTextResult({ status: res.status, ...data });
      },
    },
  ];
}

export function registerNexaFlowWebMcpTools(options: {
  navigate: (to: string) => void;
  doc?: unknown;
  nav?: unknown;
  fetchImpl?: typeof fetch;
}): () => void {
  const modelContext = getWebMcpModelContext(options.doc, options.nav);
  if (!modelContext) {
    return () => {};
  }

  const tools = buildNexaFlowWebMcpTools({
    navigate: options.navigate,
    fetchImpl: options.fetchImpl,
  });

  const cleanups: Array<() => void> = [];

  for (const tool of tools) {
    try {
      const registration = modelContext.registerTool(tool) as
        | { unregister?: () => void }
        | undefined;
      if (registration && typeof registration.unregister === 'function') {
        cleanups.push(() => registration.unregister?.());
      } else if (typeof modelContext.unregisterTool === 'function') {
        cleanups.push(() => modelContext.unregisterTool?.(tool.name));
      }
    } catch {
      // Ignore if tool was already registered or if browser rejects duplicate registration
    }
  }

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}
