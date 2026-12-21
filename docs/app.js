import {
  ToolError,
  WebMcpBridge,
  createSessionConfirmHandler,
  defineTool,
} from './dist/index.js';
import { createMockModelContext } from './dist/testing/index.js';

// ---------------------------------------------------------------------------
// 1. Sample Store State (Acme Store)
// ---------------------------------------------------------------------------
const CATALOG = [
  { sku: 'KB-PRO', name: 'Mechanical Keyboard', price: 149 },
  { sku: 'DOCK-USBC', name: 'USB-C Thunderbolt Dock', price: 89 },
  { sku: 'CAM-4K', name: 'Studio 4K Webcam', price: 129 },
  { sku: 'HP-ANC', name: 'ANC Wireless Headphones', price: 249 },
];

const PROMOS = {
  SAVE10: 10,
  WEBMCP20: 20,
  AGENT25: 25,
};

const SAMPLE_ARGS = {
  acme_store_cart_get_cart: {},
  acme_store_cart_add_to_cart: { sku: 'KB-PRO', qty: 1 },
  acme_store_cart_apply_promo: { code: 'WEBMCP20' },
  acme_store_cart_checkout_cart: { shippingMethod: 'express' },
};

const store = {
  items: [{ sku: 'DOCK-USBC', name: 'USB-C Thunderbolt Dock', qty: 1, price: 89 }],
  promoCode: null,
  discountPct: 0,
  orders: [],
  savedCardNumber: '4532119844219012',
};

function computeTotals() {
  const subtotal = store.items.reduce((sum, item) => sum + item.price * item.qty, 0);
  const discount = Math.round((subtotal * store.discountPct) / 100);
  const total = Math.max(0, subtotal - discount);
  return { subtotal, discount, total };
}

// ---------------------------------------------------------------------------
// 2. Native + Simulated Dual-Mode ModelContext Surface
// ---------------------------------------------------------------------------
const mockContext = createMockModelContext();
const nativeApi =
  (typeof document !== 'undefined' && document.modelContext) ||
  (typeof navigator !== 'undefined' && navigator.modelContext) ||
  null;
const nativeSource =
  typeof document !== 'undefined' && document.modelContext
    ? 'document.modelContext'
    : typeof navigator !== 'undefined' && navigator.modelContext
      ? 'navigator.modelContext'
      : null;

/**
 * Mirrors tool registrations to both the real browser WebMCP surface (if available)
 * and our in-page MockModelContext so both real browser AI agents AND the interactive
 * playground simulator work seamlessly.
 */
const activeModelContext = nativeApi
  ? {
      registerTool(tool, options) {
        const nativeHandle = nativeApi.registerTool(tool, options);
        const mockHandle = mockContext.registerTool(tool, options);
        return {
          unregister() {
            nativeHandle?.unregister?.();
            mockHandle?.unregister?.();
          },
        };
      },
      unregisterTool(name) {
        nativeApi.unregisterTool?.(name);
        mockContext.unregisterTool?.(name);
      },
    }
  : mockContext;

// ---------------------------------------------------------------------------
// 3. DOM References
// ---------------------------------------------------------------------------
const el = {
  contextPill: document.getElementById('context-pill'),
  contextPillText: document.getElementById('context-pill-text'),
  statTools: document.getElementById('stat-tools'),
  statCalls: document.getElementById('stat-calls'),
  confirmPolicySelect: document.getElementById('confirm-policy-select'),
  sessionConfirmToggle: document.getElementById('session-confirm-toggle'),
  piiMiddlewareToggle: document.getElementById('pii-middleware-toggle'),
  cartScopeToggle: document.getElementById('cart-scope-toggle'),
  clearSessionBtn: document.getElementById('clear-session-btn'),
  resetStoreBtn: document.getElementById('reset-store-btn'),
  catalogList: document.getElementById('catalog-list'),
  cartBadge: document.getElementById('cart-badge'),
  cartItems: document.getElementById('cart-items'),
  cartSummary: document.getElementById('cart-summary'),
  ordersList: document.getElementById('orders-list'),
  toolRegistry: document.getElementById('tool-registry'),
  selectedToolName: document.getElementById('selected-tool-name'),
  toolArgsInput: document.getElementById('tool-args-input'),
  invokeToolBtn: document.getElementById('invoke-tool-btn'),
  abortCallBtn: document.getElementById('abort-call-btn'),
  resultStatusBadge: document.getElementById('result-status-badge'),
  toolResultOutput: document.getElementById('tool-result-output'),
  auditStream: document.getElementById('audit-stream'),
  clearAuditBtn: document.getElementById('clear-audit-btn'),
  copyInstallBtn: document.getElementById('copy-install-btn'),
  copySnippetBtn: document.getElementById('copy-snippet-btn'),
  codeSnippetDisplay: document.getElementById('code-snippet-display'),
  hitlDialog: document.getElementById('hitl-dialog'),
  hitlDescription: document.getElementById('hitl-description'),
  hitlToolName: document.getElementById('hitl-tool-name'),
  hitlInputJson: document.getElementById('hitl-input-json'),
  hitlApproveBtn: document.getElementById('hitl-approve-btn'),
  hitlDeclineBtn: document.getElementById('hitl-decline-btn'),
};

// Update context indicator pill
if (nativeSource) {
  el.contextPill.className = 'status-pill status-pill--native';
  el.contextPillText.textContent = `Native WebMCP (${nativeSource})`;
} else {
  el.contextPill.className = 'status-pill status-pill--sim';
  el.contextPillText.textContent = 'Simulated WebMCP (createMockModelContext)';
}

// ---------------------------------------------------------------------------
// 4. Accessible HITL Confirmation Modal
// ---------------------------------------------------------------------------
function promptHitlModal({ toolName, description, message, input, signal }) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }

    el.hitlToolName.textContent = toolName;
    el.hitlDescription.textContent = message ?? description;
    el.hitlInputJson.textContent = JSON.stringify(input, null, 2);

    let settled = false;
    const finish = (approved) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      el.hitlApproveBtn.removeEventListener('click', onApprove);
      el.hitlDeclineBtn.removeEventListener('click', onDecline);
      el.hitlDialog.removeEventListener('cancel', onDecline);
      if (el.hitlDialog.open) {
        el.hitlDialog.close();
      }
      resolve(approved);
    };

    const onApprove = () => finish(true);
    const onDecline = () => finish(false);
    const onAbort = () => finish(false);

    el.hitlApproveBtn.addEventListener('click', onApprove);
    el.hitlDeclineBtn.addEventListener('click', onDecline);
    el.hitlDialog.addEventListener('cancel', onDecline);
    signal.addEventListener('abort', onAbort, { once: true });

    el.hitlDialog.showModal();
  });
}

const sessionConfirmHandler = createSessionConfirmHandler(promptHitlModal);

// ---------------------------------------------------------------------------
// 5. Bridge, Middleware, Scoped Tools & Audit Stream
// ---------------------------------------------------------------------------
let bridge = null;
let cartScope = null;
let removePiiMiddleware = null;
let selectedToolName = 'acme_store_cart_add_to_cart';
let inFlightController = null;
const auditEntries = [];

const piiRedactionMiddleware = async (_ctx, next) => {
  const result = await next();
  const redactText = (text) => text.replace(/\b\d{12,16}\b/g, (m) => `••••-••••-••••-${m.slice(-4)}`);

  const content = result.content.map((block) =>
    block.type === 'text' ? { ...block, text: redactText(block.text) } : block
  );

  let structuredContent = result.structuredContent;
  if (structuredContent && typeof structuredContent.savedCard === 'string') {
    structuredContent = {
      ...structuredContent,
      savedCard: redactText(structuredContent.savedCard),
    };
  }

  return { ...result, content, structuredContent };
};

const cartTools = [
  defineTool({
    name: 'get_cart',
    description: 'Returns the current items, promo discount, subtotal, and saved payment card.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      const { subtotal, discount, total } = computeTotals();
      return {
        items: store.items,
        promoCode: store.promoCode,
        subtotal,
        discount,
        total,
        currency: 'USD',
        savedCard: store.savedCardNumber,
      };
    },
  }),
  defineTool({
    name: 'add_to_cart',
    description: 'Adds a product SKU to the active shopping cart (rate-limited to 4 calls / 10s).',
    riskLevel: 'mutate_low',
    rateLimit: { maxCalls: 4, windowMs: 10000 },
    inputSchema: {
      type: 'object',
      properties: {
        sku: {
          type: 'string',
          enum: CATALOG.map((p) => p.sku),
          description: 'Product SKU identifier',
        },
        qty: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          default: 1,
          description: 'Quantity to add (1–10)',
        },
      },
      required: ['sku'],
    },
    execute: async ({ sku, qty }) => {
      const product = CATALOG.find((p) => p.sku === sku);
      const existing = store.items.find((i) => i.sku === sku);
      if (existing) {
        existing.qty += qty;
      } else {
        store.items.push({ sku: product.sku, name: product.name, price: product.price, qty });
      }
      renderAll();
      return { status: 'added', sku, qty, cartCount: store.items.reduce((s, i) => s + i.qty, 0) };
    },
  }),
  defineTool({
    name: 'apply_promo',
    description: 'Applies an uppercase alphanumeric promo code (try SAVE10, WEBMCP20, or AGENT25).',
    riskLevel: 'mutate_low',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          minLength: 4,
          maxLength: 12,
          pattern: '^[A-Z0-9]+$',
          description: 'Uppercase promo code',
        },
      },
      required: ['code'],
    },
    execute: async ({ code }) => {
      const pct = PROMOS[code];
      if (!pct) {
        throw new ToolError(`Unknown promo code "${code}". Try SAVE10, WEBMCP20, or AGENT25.`);
      }
      store.promoCode = code;
      store.discountPct = pct;
      renderAll();
      return { applied: code, discountPct: pct, ...computeTotals() };
    },
  }),
  defineTool({
    name: 'checkout_cart',
    description: 'Places the order and charges the saved payment method (concurrency: drop).',
    riskLevel: 'mutate_high',
    concurrency: 'drop',
    isAvailable: () => store.items.length > 0,
    confirmation: {
      message: ({ shippingMethod }) =>
        `Place the order for $${computeTotals().total} with ${shippingMethod} shipping and charge the saved card?`,
    },
    inputSchema: {
      type: 'object',
      properties: {
        shippingMethod: {
          type: 'string',
          enum: ['standard', 'express'],
          default: 'standard',
          description: 'Selected shipping speed',
        },
      },
    },
    execute: async ({ shippingMethod }, { signal, confirmedByHuman }) => {
      // Simulated async payment network call that respects AbortSignal
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 650);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason ?? new DOMException('Checkout aborted', 'AbortError'));
          },
          { once: true }
        );
      });

      const { total } = computeTotals();
      const order = {
        orderId: `ORD-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
        total,
        shippingMethod,
        confirmedByHuman,
        itemCount: store.items.reduce((s, i) => s + i.qty, 0),
      };
      store.orders.unshift(order);
      store.items = [];
      store.promoCode = null;
      store.discountPct = 0;
      renderAll();
      return order;
    },
  }),
];

function rebuildBridge() {
  bridge?.destroy();
  removePiiMiddleware = null;

  const confirmPolicy = el.confirmPolicySelect.value;
  const useSessionConfirm = el.sessionConfirmToggle.checked;

  bridge = new WebMcpBridge({
    namespace: 'acme_store',
    modelContext: activeModelContext,
    confirmPolicy,
    timeoutMs: 6000,
    onConfirmRequired: useSessionConfirm ? sessionConfirmHandler : promptHitlModal,
    onAuditLog: (entry) => {
      auditEntries.unshift(entry);
      if (auditEntries.length > 40) {
        auditEntries.pop();
      }
      renderAuditLog();
    },
    onToolsChange: () => {
      renderToolRegistry();
    },
  });

  if (el.piiMiddlewareToggle.checked) {
    removePiiMiddleware = bridge.use(piiRedactionMiddleware);
  }

  cartScope = bridge.scope('cart');
  if (el.cartScopeToggle.checked) {
    cartScope.registerMany(cartTools);
  }

  renderAll();
}

// ---------------------------------------------------------------------------
// 6. UI Rendering
// ---------------------------------------------------------------------------
function renderCatalog() {
  el.catalogList.innerHTML = CATALOG.map(
    (p) => `
      <div class="product-card">
        <div>
          <div class="product-title">${p.name}</div>
          <div class="product-meta">${p.sku} • $${p.price}</div>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" data-add-sku="${p.sku}">
          + Add
        </button>
      </div>
    `
  ).join('');
}

function renderCart() {
  const totalQty = store.items.reduce((s, i) => s + i.qty, 0);
  el.cartBadge.textContent = `${totalQty} ${totalQty === 1 ? 'item' : 'items'}`;

  if (store.items.length === 0) {
    el.cartItems.innerHTML = `<p class="empty-state">Cart is empty. <code>checkout_cart</code> is unavailable until an item is added.</p>`;
  } else {
    el.cartItems.innerHTML = store.items
      .map(
        (item) => `
          <div class="cart-row">
            <span><strong>${item.name}</strong> <span class="muted">(${item.sku}) ×${item.qty}</span></span>
            <span>$${item.price * item.qty}</span>
          </div>
        `
      )
      .join('');
  }

  const { subtotal, discount, total } = computeTotals();
  el.cartSummary.innerHTML = `
    <div class="summary-line"><span class="muted">Subtotal</span><span>$${subtotal}</span></div>
    ${
      store.promoCode
        ? `<div class="summary-line"><span class="muted">Promo (${store.promoCode} -${store.discountPct}%)</span><span style="color: var(--green)">-$${discount}</span></div>`
        : ''
    }
    <div class="summary-line summary-total"><span>Total</span><span>$${total} USD</span></div>
  `;

  if (store.orders.length === 0) {
    el.ordersList.innerHTML = `<p class="empty-state">No orders placed yet. Run <code>checkout_cart</code> as an agent.</p>`;
  } else {
    el.ordersList.innerHTML = store.orders
      .slice(0, 4)
      .map(
        (o) => `
          <div class="order-row">
            <span><code>${o.orderId}</code> • ${o.itemCount} items (${o.shippingMethod})</span>
            <strong>$${o.total}</strong>
          </div>
        `
      )
      .join('');
  }
}

function riskBadgeClass(riskLevel) {
  if (riskLevel === 'read') return 'badge--read';
  if (riskLevel === 'mutate_low') return 'badge--low';
  return 'badge--high';
}

function renderToolRegistry() {
  const tools = bridge ? bridge.listTools() : [];
  el.statTools.textContent = String(tools.length);

  if (tools.length === 0) {
    el.toolRegistry.innerHTML = `<p class="empty-state">No tools registered. Enable <strong>Cart Scope Mounted</strong> above to re-register tools.</p>`;
    el.selectedToolName.textContent = 'None selected';
    el.invokeToolBtn.disabled = true;
    return;
  }

  if (!tools.some((t) => t.name === selectedToolName)) {
    selectedToolName = tools[0].name;
    el.toolArgsInput.value = JSON.stringify(SAMPLE_ARGS[selectedToolName] ?? {}, null, 2);
  }
  el.selectedToolName.textContent = selectedToolName;
  el.invokeToolBtn.disabled = false;

  el.toolRegistry.innerHTML = tools
    .map((t) => {
      const hints = [];
      if (t.annotations.readOnlyHint) hints.push('readOnlyHint');
      if (t.annotations.destructiveHint) hints.push('destructiveHint');
      if (t.annotations.consequentialHint) hints.push('consequentialHint');
      if (t.concurrency !== 'parallel') hints.push(`concurrency:${t.concurrency}`);
      if (t.rateLimit) hints.push(`rate:${t.rateLimit.maxCalls}/${t.rateLimit.windowMs / 1000}s`);
      if (t.timeoutMs) hints.push(`timeout:${t.timeoutMs}ms`);

      return `
        <button
          type="button"
          class="tool-card ${t.name === selectedToolName ? 'is-selected' : ''}"
          data-select-tool="${t.name}"
        >
          <div class="tool-card-top">
            <span class="tool-name">${t.name}</span>
            <div class="tool-badges">
              <span class="badge ${riskBadgeClass(t.riskLevel)}">${t.riskLevel}</span>
              <span class="badge ${t.available ? 'badge--success' : 'badge--neutral'}">
                ${t.available ? 'available' : 'unavailable'}
              </span>
            </div>
          </div>
          <p class="tool-desc">${t.description}</p>
          <div class="tool-hints">
            ${hints.map((h) => `<span class="hint-tag">${h}</span>`).join('')}
          </div>
        </button>
      `;
    })
    .join('');
}

function renderAuditLog() {
  el.statCalls.textContent = String(auditEntries.length);

  if (auditEntries.length === 0) {
    el.auditStream.innerHTML = `<p class="empty-state">Waiting for tool invocations…</p>`;
    return;
  }

  el.auditStream.innerHTML = auditEntries
    .map((entry) => {
      const time = new Date(entry.timestamp).toLocaleTimeString();
      return `
        <div class="audit-entry">
          <div class="audit-top">
            <code class="tool-name">${entry.tool}</code>
            <span class="badge badge--${entry.status}">${entry.status}</span>
          </div>
          <div class="audit-meta">
            <span>${time}</span>
            <span>risk:${entry.riskLevel}</span>
            <span>spec:${entry.targetSpec}</span>
            <span>${entry.durationMs}ms</span>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderResult(result) {
  el.toolResultOutput.textContent = JSON.stringify(result, null, 2);
  if (result.isError) {
    el.resultStatusBadge.className = 'badge badge--error';
    el.resultStatusBadge.textContent = 'isError: true';
  } else {
    el.resultStatusBadge.className = 'badge badge--success';
    el.resultStatusBadge.textContent = 'Success';
  }
}

function renderAll() {
  renderCart();
  renderToolRegistry();
  renderAuditLog();
}

// ---------------------------------------------------------------------------
// 7. Invoking Tools & Guided Demo Scenarios
// ---------------------------------------------------------------------------
async function invokeAgentTool(toolName, args) {
  if (!mockContext.hasTool(toolName)) {
    renderResult({
      isError: true,
      content: [{ type: 'text', text: `Tool "${toolName}" is not currently registered.` }],
    });
    return null;
  }

  const controller = new AbortController();
  inFlightController = controller;
  el.abortCallBtn.disabled = false;

  try {
    const res = await mockContext.invoke(toolName, args, { signal: controller.signal });
    renderResult(res);
    renderToolRegistry();
    return res;
  } finally {
    if (inFlightController === controller) {
      inFlightController = null;
      el.abortCallBtn.disabled = true;
    }
  }
}

async function runScenario(scenario) {
  if (!el.cartScopeToggle.checked) {
    el.cartScopeToggle.checked = true;
    cartScope.registerMany(cartTools);
    renderToolRegistry();
  }

  switch (scenario) {
    case 'add-keyboard':
      selectTool('acme_store_cart_add_to_cart', { sku: 'KB-PRO', qty: 2 });
      await invokeAgentTool('acme_store_cart_add_to_cart', { sku: 'KB-PRO', qty: 2 });
      break;

    case 'read-cart':
      selectTool('acme_store_cart_get_cart', {});
      await invokeAgentTool('acme_store_cart_get_cart', {});
      break;

    case 'apply-promo':
      selectTool('acme_store_cart_apply_promo', { code: 'WEBMCP20' });
      await invokeAgentTool('acme_store_cart_apply_promo', { code: 'WEBMCP20' });
      break;

    case 'schema-error': {
      const badArgs = { sku: 'UNKNOWN-SKU', qty: -3.5 };
      selectTool('acme_store_cart_add_to_cart', badArgs);
      await invokeAgentTool('acme_store_cart_add_to_cart', badArgs);
      break;
    }

    case 'rate-limit': {
      selectTool('acme_store_cart_add_to_cart', { sku: 'CAM-4K', qty: 1 });
      let lastRes = null;
      for (let i = 0; i < 5; i += 1) {
        lastRes = await invokeAgentTool('acme_store_cart_add_to_cart', { sku: 'CAM-4K', qty: 1 });
      }
      if (lastRes) renderResult(lastRes);
      break;
    }

    case 'checkout':
      if (store.items.length === 0) {
        store.items.push({ sku: 'KB-PRO', name: 'Mechanical Keyboard', qty: 1, price: 149 });
        renderAll();
      }
      selectTool('acme_store_cart_checkout_cart', { shippingMethod: 'express' });
      await invokeAgentTool('acme_store_cart_checkout_cart', { shippingMethod: 'express' });
      break;

    case 'concurrent-drop': {
      if (store.items.length === 0) {
        store.items.push({ sku: 'HP-ANC', name: 'ANC Wireless Headphones', qty: 1, price: 249 });
        renderAll();
      }
      selectTool('acme_store_cart_checkout_cart', { shippingMethod: 'standard' });
      const first = invokeAgentTool('acme_store_cart_checkout_cart', { shippingMethod: 'standard' });
      // Fire overlapping checkout 40ms later to trigger concurrency: 'drop'
      await new Promise((r) => setTimeout(r, 40));
      const second = await invokeAgentTool('acme_store_cart_checkout_cart', {
        shippingMethod: 'standard',
      });
      const firstRes = await first;
      renderResult({
        note: 'Fired two overlapping checkouts with concurrency: "drop"',
        firstInvocation: firstRes,
        secondInvocation: second,
      });
      break;
    }
  }
}

function selectTool(name, customArgs) {
  selectedToolName = name;
  el.selectedToolName.textContent = name;
  el.toolArgsInput.value = JSON.stringify(customArgs ?? SAMPLE_ARGS[name] ?? {}, null, 2);
  renderToolRegistry();
}

// ---------------------------------------------------------------------------
// 8. Code Snippets Tabs
// ---------------------------------------------------------------------------
const CODE_SNIPPETS = {
  core: `import { WebMcpBridge, createSessionConfirmHandler } from '@gilfink/webmcp-bridge';

const bridge = new WebMcpBridge({
  namespace: 'acme_store',
  confirmPolicy: 'mutate_high',
  timeoutMs: 6000,
  // Approvals are remembered per tool + arguments, for 10 minutes
  onConfirmRequired: createSessionConfirmHandler(
    async ({ toolName, message, description }) =>
      window.confirm(message ?? \`Allow AI agent to run "\${toolName}" (\${description})?\`),
    { ttlMs: 10 * 60_000 }
  ),
  onAuditLog: (entry) => console.debug('[WebMCP Audit]', entry),
});

// Add PII redaction middleware
bridge.use(async (_ctx, next) => {
  const result = await next();
  return {
    ...result,
    content: result.content.map((b) =>
      b.type === 'text' ? { ...b, text: b.text.replace(/\\b\\d{16}\\b/g, '[REDACTED]') } : b
    ),
  };
});

// Scope registrations per feature module
const cartScope = bridge.scope('cart', { concurrency: 'drop' });
cartScope.registerMany(cartTools);`,

  define: `import { defineTool } from '@gilfink/webmcp-bridge';

// Input types are inferred directly from inputSchema (or a Standard Schema v1 validator)
export const addToCartTool = defineTool({
  name: 'add_to_cart',
  description: 'Adds a product SKU to the active shopping cart.',
  riskLevel: 'mutate_low',
  rateLimit: { maxCalls: 4, windowMs: 10_000 },
  inputSchema: {
    type: 'object',
    properties: {
      sku: { type: 'string', enum: ['KB-PRO', 'DOCK-USBC', 'CAM-4K', 'HP-ANC'] },
      qty: { type: 'integer', minimum: 1, maximum: 10, default: 1 },
    },
    required: ['sku'],
  },
  // input is inferred as { sku: 'KB-PRO' | 'DOCK-USBC' | 'CAM-4K' | 'HP-ANC'; qty: number }
  execute: async ({ sku, qty }) => cartStore.addItem(sku, qty),
});`,

  react: `import { WebMcpBridge } from '@gilfink/webmcp-bridge';
import { WebMcpProvider, useWebMcpTool } from '@gilfink/webmcp-bridge/react';

const bridge = new WebMcpBridge({ namespace: 'acme_store' });

export function App() {
  return (
    <WebMcpProvider bridge={bridge}>
      <CartPanel />
    </WebMcpProvider>
  );
}

function CartPanel() {
  useWebMcpTool({
    name: 'get_cart',
    description: 'Returns the current cart items.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ items: [] }),
  });

  return <div>Cart</div>;
}`,

  angular: `import { Component } from '@angular/core';
import { provideWebMcpBridge, registerWebMcpTool } from '@gilfink/webmcp-bridge/angular';

// In app.config.ts (or component providers):
// providers: [provideWebMcpBridge({ namespace: 'acme_store' })]

@Component({ selector: 'app-cart', template: '' })
export class CartComponent {
  constructor() {
    registerWebMcpTool({
      name: 'get_cart',
      description: 'Returns the current cart items.',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ items: [] }),
    });
  }
}`,

  vue: `import { ref } from 'vue';
import { provideWebMcpBridge, useWebMcpTool } from '@gilfink/webmcp-bridge/vue';

// In root component setup:
provideWebMcpBridge({ namespace: 'acme_store' });

// In any descendant component setup:
const isSignedIn = ref(true);

useWebMcpTool(
  {
    name: 'get_cart',
    description: 'Returns the current cart items.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ items: [] }),
  },
  { enabled: isSignedIn }
);`,

  lit: `import { LitElement, html } from 'lit';
import { WebMcpBridge } from '@gilfink/webmcp-bridge';
import { WebMcpController } from '@gilfink/webmcp-bridge/lit';

const bridge = new WebMcpBridge({ namespace: 'acme_store' });

export class CartElement extends LitElement {
  private readonly webMcp = new WebMcpController(this, bridge, [
    {
      name: 'get_cart',
      description: 'Returns the current cart items.',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ items: [] }),
    },
  ]);

  override render() {
    return html\`<div>Cart</div>\`;
  }
}`,

  testing: `import { createTestBridge } from '@gilfink/webmcp-bridge/testing';

const { bridge, invoke, auditLogs, confirmations, cleanup } = createTestBridge({
  namespace: 'acme_store',
  autoConfirm: true,
});

bridge.register(checkoutTool);

const result = await invoke('checkout_cart', { shippingMethod: 'express' });
expect(result.isError).toBeUndefined();
expect(confirmations).toHaveLength(1);
expect(auditLogs[0].status).toBe('success');

cleanup();`,
};

let activeTab = 'core';
function renderCodeTab(tabName) {
  activeTab = tabName;
  el.codeSnippetDisplay.textContent = CODE_SNIPPETS[tabName];
  document.querySelectorAll('.tab').forEach((btn) => {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
}

// ---------------------------------------------------------------------------
// 9. Event Listeners & Init
// ---------------------------------------------------------------------------
el.catalogList.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-add-sku]');
  if (!btn) return;
  const sku = btn.dataset.addSku;
  const product = CATALOG.find((p) => p.sku === sku);
  const existing = store.items.find((i) => i.sku === sku);
  if (existing) {
    existing.qty += 1;
  } else {
    store.items.push({ sku: product.sku, name: product.name, price: product.price, qty: 1 });
  }
  renderAll();
});

el.toolRegistry.addEventListener('click', (e) => {
  const card = e.target.closest('[data-select-tool]');
  if (!card) return;
  selectTool(card.dataset.selectTool);
});

document.querySelector('.scenario-buttons').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-scenario]');
  if (!btn) return;
  void runScenario(btn.dataset.scenario);
});

el.invokeToolBtn.addEventListener('click', async () => {
  if (!selectedToolName) return;
  let parsedArgs;
  try {
    parsedArgs = JSON.parse(el.toolArgsInput.value || '{}');
  } catch (err) {
    renderResult({
      isError: true,
      content: [{ type: 'text', text: `Invalid JSON input: ${err.message}` }],
    });
    return;
  }
  await invokeAgentTool(selectedToolName, parsedArgs);
});

el.abortCallBtn.addEventListener('click', () => {
  inFlightController?.abort(new DOMException('Aborted by user from simulator', 'AbortError'));
});

el.confirmPolicySelect.addEventListener('change', rebuildBridge);
el.sessionConfirmToggle.addEventListener('change', rebuildBridge);

el.piiMiddlewareToggle.addEventListener('change', () => {
  if (el.piiMiddlewareToggle.checked) {
    if (!removePiiMiddleware) {
      removePiiMiddleware = bridge.use(piiRedactionMiddleware);
    }
  } else {
    removePiiMiddleware?.();
    removePiiMiddleware = null;
  }
});

el.cartScopeToggle.addEventListener('change', () => {
  if (el.cartScopeToggle.checked) {
    cartScope.registerMany(cartTools);
  } else {
    cartScope.destroy();
  }
  renderToolRegistry();
});

el.clearSessionBtn.addEventListener('click', () => {
  sessionConfirmHandler.clear();
  el.clearSessionBtn.textContent = 'Approvals Cleared ✓';
  setTimeout(() => {
    el.clearSessionBtn.textContent = 'Reset Session Approvals';
  }, 1500);
});

el.resetStoreBtn.addEventListener('click', () => {
  store.items = [{ sku: 'DOCK-USBC', name: 'USB-C Thunderbolt Dock', qty: 1, price: 89 }];
  store.promoCode = null;
  store.discountPct = 0;
  store.orders = [];
  renderAll();
});

el.clearAuditBtn.addEventListener('click', () => {
  auditEntries.length = 0;
  renderAuditLog();
});

document.querySelector('.tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tab]');
  if (!btn) return;
  renderCodeTab(btn.dataset.tab);
});

async function copyWithFeedback(button, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied ✓';
    setTimeout(() => {
      button.textContent = label;
    }, 1400);
  } catch {
    button.textContent = 'Copy failed';
  }
}

el.copyInstallBtn.addEventListener('click', () =>
  copyWithFeedback(el.copyInstallBtn, 'pnpm add @gilfink/webmcp-bridge', 'Copy')
);

el.copySnippetBtn.addEventListener('click', () =>
  copyWithFeedback(el.copySnippetBtn, CODE_SNIPPETS[activeTab], 'Copy Snippet')
);

// Boot
renderCatalog();
renderCodeTab('core');
el.toolArgsInput.value = JSON.stringify(SAMPLE_ARGS[selectedToolName], null, 2);
rebuildBridge();
