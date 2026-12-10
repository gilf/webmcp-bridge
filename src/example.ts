import { WebMcpBridge } from './webMCPBridge.js';

export const agentBridge = new WebMcpBridge({
  namespace: 'acme_store',
  onConfirmRequired: async ({ toolName, description, input }) => {
    // Next line can be replaced with any confirmation dialog
    return window.confirm(
      `AI Agent requests permission to run "${toolName}" (${description}) with:\n${JSON.stringify(input, null, 2)}`
    );
  },
  onAuditLog: (entry) => {
    console.debug('[WebMCP Audit]', entry);
  },
});

export function mountCartAgentTools(cartStore: {
  getItems: () => Array<{ sku: string; qty: number; price: number }>;
  addItem: (sku: string, qty: number) => Promise<void>;
  submitOrder: (shippingMethod: string) => Promise<{ orderId: string }>;
}) {
  const unregisterGetCart = agentBridge.register({
    name: 'get_cart',
    description: 'Returns the current items and subtotal in the user shopping cart.',
    riskLevel: 'read',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      const items = cartStore.getItems();
      const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
      return { items, total, currency: 'USD' };
    },
  });

  const unregisterAdd = agentBridge.register<{ sku: string; qty: number }>({
    name: 'add_to_cart',
    description: 'Adds a product SKU to the active shopping cart.',
    riskLevel: 'mutate_low',
    inputSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string', description: 'Product SKU identifier' },
        qty: { type: 'number', description: 'Quantity to add' },
      },
      required: ['sku', 'qty'],
    },
    execute: async ({ sku, qty }) => {
      await cartStore.addItem(sku, qty);
      return { status: 'added', sku, qty };
    },
  });

  const unregisterCheckout = agentBridge.register<{ shippingMethod: string }>({
    name: 'checkout_cart',
    description: 'Places the order and charges the saved payment method.',
    riskLevel: 'mutate_high',
    isAvailable: () => cartStore.getItems().length > 0,
    inputSchema: {
      type: 'object',
      properties: {
        shippingMethod: {
          type: 'string',
          enum: ['standard', 'express'],
          description: 'Selected shipping speed',
        },
      },
      required: ['shippingMethod'],
    },
    execute: async ({ shippingMethod }) => {
      // Uses existing browser session cookies automatically
      return await cartStore.submitOrder(shippingMethod);
    },
  });

  return () => {
    unregisterGetCart();
    unregisterAdd();
    unregisterCheckout();
  };
}