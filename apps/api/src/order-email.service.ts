import { Inject, Injectable } from '@nestjs/common';
import { orderNotificationRecipients, rawEmailAddress, type AppConfig } from '@daja/config';
import type { DbClient } from '@daja/database';
import { emailPreheader } from '@daja/shared';
import { CONFIG } from './tokens.js';
import { EmailDeliveryService, type TransactionalEmail } from './email-delivery.service.js';
import { legalDocument, type LegalDocument } from './legal-policy-content.js';

interface OrderEmailPayload {
  legalSnapshot?: unknown;
  note?: string;
  docId?: string;
  id?: string;
  version?: number;
  displayId: string;
  customer: Record<string, unknown>;
  customerEmailDisabled?: boolean;
  items: unknown[];
  subtotal: number;
  discountAmount: number;
  shippingCost: number;
  finalTotal: number;
  currency: string;
  promoCode?: string | null;
  shippingMethod: string;
  paymentMethod: string;
  status: string;
  createdAt: Date | string;
}

interface OrderItem {
  engravingText: string;
  name: string;
  brand: string;
  quantity: number;
  price: number;
  total: number;
  image: string;
}

interface ShippingDetails {
  text: string;
  method: string;
  address: string;
}

interface StatusPresentation {
  title: string;
  description: string;
  color: string;
}

@Injectable()
export class OrderEmailService {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly delivery: EmailDeliveryService
  ) {}

  async sendOrderCreated(order: OrderEmailPayload, client?: DbClient): Promise<void> {
    const admin = this.adminNewOrderEmail(order);
    const eventId = order.docId ?? order.id ?? order.displayId;
    const emails: Promise<void>[] = admin.recipients.length
      ? [
          this.delivery.send(
            { ...admin, deduplicationKey: `order-created:${eventId}:admin` },
            client
          )
        ]
      : [];
    const customerEmail = customerValue(order.customer, 'email');
    if (customerEmail && !order.customerEmailDisabled) {
      emails.push(
        this.delivery.send(
          {
            ...this.customerConfirmationEmail(order, customerEmail),
            deduplicationKey: `order-created:${eventId}:customer`
          },
          client
        )
      );
    }
    await Promise.all(emails);
  }

  async sendStatusUpdate(order: OrderEmailPayload, client?: DbClient): Promise<void> {
    if (order.customerEmailDisabled) return;
    const customerEmail = customerValue(order.customer, 'email');
    if (!customerEmail) return;
    await this.delivery.send(
      {
        ...this.customerStatusEmail(order, customerEmail),
        deduplicationKey: `order-status:${order.docId ?? order.id ?? order.displayId}:${order.version}`
      },
      client
    );
  }

  private customerConfirmationEmail(
    order: OrderEmailPayload,
    recipient: string
  ): TransactionalEmail {
    const name = customerGreetingName(order.customer);
    const items = orderItems(order);
    const shipping = shippingDetails(order);
    return {
      recipients: [recipient],
      fromEmail: this.orderFromEmail(),
      subject: 'Potvrda porudžbine #' + order.displayId + ' | DajaShop',
      text: customerOrderText({
        heading: 'Hvala, porudžbina #' + order.displayId + ' je primljena.',
        name,
        order,
        items,
        shipping,
        footer:
          'Ova poruka potvrđuje prijem zahteva. O prihvatanju i slanju porudžbine obavestićemo vas zasebno.\n\n' +
          legalOrderText(order)
      }),
      html: emailPage({
        siteUrl: this.config.STOREFRONT_PUBLIC_BASE_URL,
        eyebrow: 'PORUDŽBINA #' + escapeHtml(order.displayId),
        title: 'Hvala, porudžbina je primljena.',
        introduction:
          'Zdravo ' +
          escapeHtml(name) +
          ', hvala na poverenju. Proverićemo dostupnost i obavestiti vas o prihvatanju porudžbine.',
        content:
          (order.note ? '<p>Napomena: ' + escapeHtml(order.note) + '</p>' : '') +
          orderSummaryHtml(order, items) +
          orderStatusHtml(order) +
          orderDetailsHtml(order, shipping) +
          legalOrderHtml(order),
        footer:
          'Sačuvajte ovaj email kao potvrdu porudžbine. Za sva pitanja odgovorite direktno na ovu poruku.'
      }),
      tag: 'order-confirmation'
    };
  }

  private adminNewOrderEmail(order: OrderEmailPayload): TransactionalEmail {
    const name = customerName(order.customer);
    const email = customerValue(order.customer, 'email') || 'Nije unet';
    const phone = customerValue(order.customer, 'phone') || 'Nije unet';
    const items = orderItems(order);
    const shipping = shippingDetails(order);
    const recipients = orderNotificationRecipients(this.config);
    return {
      recipients,
      fromEmail: this.orderFromEmail(),
      subject:
        'Nova porudžbina #' +
        order.displayId +
        ' — ' +
        formatMoney(order.finalTotal, order.currency),
      text:
        adminOrderText(order, items, shipping, { name, email, phone }) +
        (order.note ? '\nNapomena: ' + order.note : ''),
      html: emailPage({
        siteUrl: this.config.STOREFRONT_PUBLIC_BASE_URL,
        eyebrow: 'NOVA PORUDŽBINA — ZA OBRADU',
        title: 'Porudžbina #' + escapeHtml(order.displayId),
        introduction:
          'Kupac <strong>' +
          escapeHtml(name) +
          '</strong> je upravo poslao porudžbinu. Ispod su svi podaci potrebni za obradu.',
        content:
          (order.note ? '<p>Napomena: ' + escapeHtml(order.note) + '</p>' : '') +
          orderSummaryHtml(order, items) +
          orderStatusHtml(order) +
          adminCustomerHtml(order, shipping, { name, email, phone }),
        footer: 'Porudžbinu možeš pregledati i ažurirati u Admin → Porudžbine.'
      }),
      tag: 'new-order-notification'
    };
  }

  private customerStatusEmail(order: OrderEmailPayload, recipient: string): TransactionalEmail {
    const name = customerGreetingName(order.customer);
    const items = orderItems(order);
    const shipping = shippingDetails(order);
    return {
      recipients: [recipient],
      fromEmail: this.orderFromEmail(),
      subject: 'Porudžbina #' + order.displayId + ': ' + order.status + ' | DajaShop',
      text: customerOrderText({
        heading: 'Status porudžbine #' + order.displayId + ' je ažuriran: ' + order.status + '.',
        name,
        order,
        items,
        shipping,
        footer: statusPresentation(order.status).description
      }),
      html: emailPage({
        siteUrl: this.config.STOREFRONT_PUBLIC_BASE_URL,
        eyebrow: 'PORUDŽBINA #' + escapeHtml(order.displayId),
        title: 'Status porudžbine je ažuriran.',
        introduction:
          'Zdravo ' +
          escapeHtml(name) +
          ', status vaše porudžbine je promenjen. Ispod možete videti trenutno stanje i kompletan pregled porudžbine.',
        content:
          orderStatusHtml(order) +
          (order.note ? '<p>Napomena: ' + escapeHtml(order.note) + '</p>' : '') +
          orderSummaryHtml(order, items) +
          orderDetailsHtml(order, shipping),
        footer: 'Ako imate pitanje u vezi porudžbine, odgovorite direktno na ovaj email.'
      }),
      tag: 'order-status-update'
    };
  }

  private orderFromEmail(): string {
    const configuredSender = this.config.SES_ORDER_FROM_EMAIL || this.config.SES_FROM_EMAIL;
    const address = rawEmailAddress(configuredSender);
    return address ? 'DajaShop <' + address + '>' : configuredSender;
  }
}

function orderSummaryHtml(order: OrderEmailPayload, items: OrderItem[]): string {
  const itemRows = items
    .map((item) => {
      const brand = item.brand
        ? '<p class="item-muted" style="margin:0 0 3px;color:#71717a;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase">' +
          escapeHtml(item.brand) +
          '</p>'
        : '';
      const unitPrice =
        item.quantity > 1
          ? '<p class="item-muted" style="margin:4px 0 0;color:#71717a;font-size:12px">' +
            escapeHtml(formatMoney(item.price, order.currency)) +
            ' po komadu</p>'
          : '';
      return (
        '<tr class="item-row"><td colspan="2" style="padding:15px 0;border-bottom:1px solid #e4e4e7">' +
        '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>' +
        '<td width="72" valign="top" style="width:72px;padding-right:14px">' +
        '<table class="product-frame" role="presentation" width="64" height="64" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="width:64px;height:64px;min-width:64px;background-color:#ffffff;background-image:linear-gradient(#ffffff,#ffffff)"><tr><td width="64" height="64" align="center" valign="middle" bgcolor="#ffffff" style="width:64px;height:64px;text-align:center;vertical-align:middle;font-size:0;line-height:0;background-color:#ffffff;background-image:linear-gradient(#ffffff,#ffffff)">' +
        productImageHtml(item) +
        '</td></tr></table>' +
        '</td>' +
        '<td valign="top" style="padding-right:10px">' +
        brand +
        '<p class="item-name" style="margin:0;color:#18181b;font-size:14px;line-height:1.4;font-weight:700">' +
        escapeHtml(item.name) +
        '</p>' +
        '<p class="item-copy" style="margin:4px 0 0;color:#52525b;font-size:13px">Količina: ' +
        escapeHtml(String(item.quantity)) +
        '</p>' +
        unitPrice +
        (item.engravingText
          ? '<p style="margin:8px 0;font-size:12px">Gravura: ' +
            escapeHtml(item.engravingText) +
            ' — konačan dizajn je uz stavku porudžbine.</p>'
          : '') +
        '</td>' +
        '<td class="item-total" valign="top" align="right" style="white-space:nowrap;color:#18181b;font-size:14px;font-weight:700">' +
        escapeHtml(formatMoney(item.total, order.currency)) +
        '</td>' +
        '</tr></table></td></tr>'
      );
    })
    .join('');
  const hasPromotion = Boolean(order.promoCode) || order.discountAmount > 0;
  const promotionLabel = order.promoCode
    ? '<code style="border:1px solid #bbf7d0;background:#f0fdf4;padding:3px 6px;color:#166534;font-family:Arial,sans-serif;font-size:12px;font-weight:700">' +
      escapeHtml(order.promoCode) +
      '</code>'
    : 'Popust';
  const promotionValue =
    order.discountAmount > 0
      ? '−' + escapeHtml(formatMoney(order.discountAmount, order.currency))
      : 'Besplatna dostava';
  const promotionRow = hasPromotion
    ? '<tr>' +
      '<td class="promotion-label" style="padding:9px 0;color:#166534;font-size:14px">Promo kod: ' +
      promotionLabel +
      '</td>' +
      '<td class="promotion-value" align="right" style="padding:9px 0;color:#166534;font-size:14px;font-weight:700">' +
      promotionValue +
      '</td>' +
      '</tr>'
    : '';
  const shippingValue =
    order.shippingCost === 0
      ? 'Besplatna'
      : escapeHtml(formatMoney(order.shippingCost, order.currency));
  return (
    '<section style="margin:28px 0">' +
    '<p class="summary-heading" style="margin:0 0 10px;color:#18181b;font-size:15px;font-weight:700">Artikli u porudžbini</p>' +
    '<table class="summary-table" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse">' +
    '<tbody>' +
    itemRows +
    '</tbody><tfoot>' +
    '<tr><td class="summary-label" style="padding:16px 0 8px;color:#71717a;font-size:14px">Međuzbir</td>' +
    '<td class="summary-value" align="right" style="padding:16px 0 8px;color:#18181b;font-size:14px;font-weight:700">' +
    escapeHtml(formatMoney(order.subtotal, order.currency)) +
    '</td></tr>' +
    '<tr><td class="summary-label" style="padding:8px 0;color:#71717a;font-size:14px">Dostava</td>' +
    '<td class="summary-value" align="right" style="padding:8px 0;color:#18181b;font-size:14px;font-weight:700">' +
    shippingValue +
    '</td></tr>' +
    promotionRow +
    '<tr><td class="summary-total" style="padding:16px 0 0;border-top:1px solid #d4d4d8;color:#18181b;font-size:18px;font-weight:800">Ukupno</td>' +
    '<td class="summary-total" align="right" style="padding:16px 0 0;border-top:1px solid #d4d4d8;color:#18181b;font-size:18px;font-weight:800">' +
    escapeHtml(formatMoney(order.finalTotal, order.currency)) +
    '</td></tr>' +
    '</tfoot></table></section>'
  );
}

function productImageHtml(item: OrderItem): string {
  if (!item.image) {
    return '<div class="product-image" style="width:64px;height:64px;color:#71717a;font-size:12px;line-height:64px;text-align:center">D</div>';
  }
  return (
    '<img class="product-image" src="' +
    escapeHtml(item.image) +
    '" alt="' +
    escapeHtml(item.name) +
    '" width="64" height="64" style="display:block;width:64px;height:64px;margin:0 auto;border:0;border-radius:3px;object-fit:cover" />'
  );
}

function orderStatusHtml(order: OrderEmailPayload): string {
  const status = statusPresentation(order.status);
  return (
    '<section class="status-block" style="margin:28px 0;padding:2px 0 2px 16px;border-left:3px solid ' +
    status.color +
    '">' +
    '<p style="margin:0 0 5px;color:' +
    status.color +
    ';font-size:11px;font-weight:800;letter-spacing:0.1em;text-transform:uppercase">Trenutni status</p>' +
    '<p class="status-title" style="margin:0;color:#18181b;font-size:18px;line-height:1.3;font-weight:700">' +
    escapeHtml(status.title) +
    '</p>' +
    '<p class="status-copy" style="margin:6px 0 0;color:#52525b;font-size:14px;line-height:1.55">' +
    escapeHtml(status.description) +
    '</section>'
  );
}

function orderDetailsHtml(order: OrderEmailPayload, shipping: ShippingDetails): string {
  const email = customerValue(order.customer, 'email') || 'Nije unet';
  const phone = customerValue(order.customer, 'phone') || 'Nije unet';
  return (
    '<section class="details-block" style="margin:28px 0">' +
    '<p class="details-heading" style="margin:0 0 10px;color:#18181b;font-size:15px;font-weight:700">Detalji porudžbine</p>' +
    detailsCardHtml([
      { label: 'Broj porudžbine', value: '#' + order.displayId },
      { label: 'Datum', value: formatOrderDate(order.createdAt) },
      { label: 'Email', value: emailLink(email), valueIsHtml: true },
      { label: 'Telefon', value: phone },
      { label: 'Adresa', value: shipping.address || shipping.method },
      { label: 'Plaćanje', value: paymentLabel(order.paymentMethod) }
    ]) +
    '</section>'
  );
}

function adminCustomerHtml(
  order: OrderEmailPayload,
  shipping: ShippingDetails,
  customer: { name: string; email: string; phone: string }
): string {
  const safeEmail = emailLink(customer.email);
  return (
    '<section class="details-block" style="margin:28px 0">' +
    '<p class="details-heading" style="margin:0 0 10px;color:#18181b;font-size:15px;font-weight:700">Podaci za obradu</p>' +
    detailsCardHtml([
      { label: 'Kupac', value: customer.name },
      { label: 'Email', value: safeEmail, valueIsHtml: true },
      { label: 'Telefon', value: customer.phone },
      { label: 'Adresa', value: shipping.address || shipping.method },
      { label: 'Isporuka', value: shipping.method },
      { label: 'Plaćanje', value: paymentLabel(order.paymentMethod) },
      { label: 'Datum porudžbine', value: formatOrderDate(order.createdAt) },
      { label: 'Broj porudžbine', value: '#' + order.displayId }
    ]) +
    '</section>'
  );
}

function detailsCardHtml(
  rows: Array<{ label: string; value: string; valueIsHtml?: boolean }>
): string {
  return (
    '<table class="details-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f4f4f5" style="width:100%;border-collapse:collapse;background-color:#f4f4f5;border:1px solid #e4e4e7">' +
    '<tbody>' +
    rows.map((row, index) => detailRowHtml(row, index === rows.length - 1)).join('') +
    '</tbody></table>'
  );
}

function detailRowHtml(
  row: { label: string; value: string; valueIsHtml?: boolean },
  isLast: boolean
): string {
  const border = isLast ? '' : 'border-bottom:1px solid #e4e4e7;';
  return (
    '<tr class="detail-row">' +
    '<td class="detail-label" width="142" valign="top" bgcolor="#f4f4f5" style="width:142px;padding:11px 14px;background-color:#f4f4f5;' +
    border +
    'color:#71717a;font-size:11px;line-height:1.45;font-weight:800;letter-spacing:0.07em;text-transform:uppercase">' +
    escapeHtml(row.label) +
    '</td><td class="detail-value" valign="top" bgcolor="#f4f4f5" style="padding:11px 14px 11px 0;background-color:#f4f4f5;' +
    border +
    'color:#27272a;font-size:13px;line-height:1.45;font-weight:600">' +
    (row.valueIsHtml ? row.value : escapeHtml(row.value)) +
    '</td></tr>'
  );
}

function emailPage(input: {
  siteUrl: string;
  eyebrow: string;
  title: string;
  introduction: string;
  content: string;
  footer: string;
}): string {
  return (
    '<!doctype html><html lang="sr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    '<style>:root{color-scheme:light dark;supported-color-schemes:light dark}.email-logo-dark{display:none!important;max-height:0;overflow:hidden}@media only screen and (max-width:640px){.email-shell{width:100% !important}.email-outer{padding:0 !important}.email-header{padding:24px 20px !important}.email-padding{padding:28px 20px !important}.mobile-block{display:block !important;width:auto !important;margin-bottom:8px !important}.product-image{width:56px !important;height:56px !important}}@media (prefers-color-scheme:dark){.email-logo-light{display:none!important}.email-logo-dark{display:block!important;max-height:none!important;overflow:visible!important}.email-body,.email-page,.email-outer,.email-shell,.email-header,.email-footer{background:#2c2c2e !important}.email-header,.email-footer,.details-block{border-color:#48484a !important}.email-padding h1,.email-padding p,.email-padding td,.email-padding a,.email-padding strong,.email-brand,.email-title,.summary-heading,.item-name,.item-total,.summary-value,.summary-total,.status-title,.details-heading,.detail-value{color:#fafafa !important}.email-eyebrow,.email-copy,.email-footer,.item-copy,.item-muted,.summary-label,.status-copy,.email-padding .detail-label{color:#c7c7cc !important}.item-row td,.details-card td,.summary-total{border-color:#48484a !important}.promotion-label,.promotion-value{color:#86efac !important}.product-frame,.product-frame td,.details-card,.details-card td{background-color:#3a3a3c !important;background-image:linear-gradient(#3a3a3c,#3a3a3c) !important}}</style>' +
    '</head><body class="email-body" style="margin:0;padding:0;background:#f4f4f5;color:#18181b;font-family:Arial,Helvetica,sans-serif">' +
    emailPreheader('DajaShop — detalji i pregled vaše porudžbine.') +
    '' +
    '<table class="email-page" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#f4f4f5"><tr><td class="email-outer" align="center" style="padding:32px 16px">' +
    '<table class="email-shell" role="presentation" width="640" cellspacing="0" cellpadding="0" border="0" style="width:640px;max-width:640px;background:#ffffff">' +
    '<tr><td class="email-header" style="padding:28px 44px;border-bottom:1px solid #e4e4e7">' +
    '<img class="email-logo-light" src="' +
    escapeHtml(new URL('/images/dajashop-email-logo.png', input.siteUrl).toString()) +
    '" alt="DajaShop" width="106" style="display:block;width:106px;height:auto;border:0"><img class="email-logo-dark" src="' +
    escapeHtml(new URL('/images/dajashop-email-logo-dark.png', input.siteUrl).toString()) +
    '" alt="DajaShop" width="106" style="display:none;width:106px;height:auto;border:0;max-height:0;overflow:hidden">' +
    '<p class="email-eyebrow" style="margin:8px 0 0;color:#71717a;font-size:12px;font-weight:700;letter-spacing:0.08em">' +
    input.eyebrow +
    '</p></td></tr>' +
    '<tr><td class="email-padding" style="padding:38px 44px">' +
    '<h1 class="email-title" style="margin:0 0 12px;color:#18181b;font-size:25px;line-height:1.25;font-weight:700">' +
    input.title +
    '</h1>' +
    '<p class="email-copy" style="margin:0;color:#52525b;font-size:16px;line-height:1.6">' +
    input.introduction +
    '</p>' +
    input.content +
    '<p style="margin:28px 0 0;color:#71717a;font-size:13px;line-height:1.6">' +
    input.footer +
    '</p></td></tr>' +
    '<tr><td class="email-footer" style="padding:20px 44px;border-top:1px solid #e4e4e7;color:#71717a;font-size:12px;line-height:1.5">' +
    'DajaShop · Automatska poruka o vašoj porudžbini' +
    '</td></tr></table></td></tr></table></body></html>'
  );
}

function customerOrderText(input: {
  heading: string;
  name: string;
  order: OrderEmailPayload;
  items: OrderItem[];
  shipping: ShippingDetails;
  footer: string;
}): string {
  return [
    'Zdravo ' + input.name + ',',
    '',
    input.heading,
    statusPresentation(input.order.status).description,
    '',
    orderTextSummary(input.order, input.items, input.shipping),
    '',
    input.order.note ? 'Napomena: ' + input.order.note : '',
    input.footer,
    'DajaShop'
  ].join('\n');
}

function adminOrderText(
  order: OrderEmailPayload,
  items: OrderItem[],
  shipping: ShippingDetails,
  customer: { name: string; email: string; phone: string }
): string {
  return [
    'Nova porudžbina #' + order.displayId,
    '',
    'Kupac: ' + customer.name,
    'Email: ' + customer.email,
    'Telefon: ' + customer.phone,
    'Datum: ' + formatOrderDate(order.createdAt),
    'Status: ' + order.status,
    'Isporuka: ' + shipping.text,
    'Plaćanje: ' + paymentLabel(order.paymentMethod),
    '',
    orderTextSummary(order, items, shipping),
    '',
    'Porudžbinu obradi u Admin → Porudžbine.'
  ].join('\n');
}

function orderTextSummary(
  order: OrderEmailPayload,
  items: OrderItem[],
  shipping: ShippingDetails
): string {
  const promotion =
    order.promoCode || order.discountAmount > 0
      ? 'Promo kod: ' +
        (order.promoCode || 'Popust') +
        (order.discountAmount > 0
          ? ' (−' + formatMoney(order.discountAmount, order.currency) + ')'
          : ' (Besplatna dostava)')
      : '';
  return [
    'Artikli:',
    ...items.map(
      (item) =>
        '- ' +
        item.name +
        ' × ' +
        item.quantity +
        ' — ' +
        formatMoney(item.total, order.currency) +
        (item.engravingText
          ? '\n  Gravura: ' + item.engravingText + ' (konačan dizajn u detaljima porudžbine)'
          : '')
    ),
    '',
    'Međuzbir: ' + formatMoney(order.subtotal, order.currency),
    'Dostava: ' +
      (order.shippingCost === 0 ? 'Besplatna' : formatMoney(order.shippingCost, order.currency)),
    promotion,
    'Ukupno: ' + formatMoney(order.finalTotal, order.currency),
    'Način isporuke: ' + shipping.method,
    'Plaćanje: ' + paymentLabel(order.paymentMethod)
  ]
    .filter(Boolean)
    .join('\n');
}

function shippingDetails(order: OrderEmailPayload): ShippingDetails {
  if (order.shippingMethod === 'pickup') {
    return {
      method: 'Lično preuzimanje u radnji',
      text: 'Lično preuzimanje u radnji',
      address: ''
    };
  }
  const address = [
    customerValue(order.customer, 'address'),
    [customerValue(order.customer, 'postalCode'), customerValue(order.customer, 'city')]
      .filter(Boolean)
      .join(' ')
  ]
    .filter(Boolean)
    .join(', ');
  return {
    method: 'Kurirska isporuka',
    text: address ? 'Kurirska isporuka — ' + address : 'Kurirska isporuka',
    address
  };
}

function orderItems(order: OrderEmailPayload): OrderItem[] {
  return order.items.map((item) => {
    const record = isRecord(item) ? item : {};
    const quantity = positiveNumber(record.qty ?? record.quantity) || 1;
    const price = nonNegativeNumber(record.price);
    const engraving = isRecord(record.engraving) ? record.engraving : null;
    const design = engraving && isRecord(engraving.design) ? engraving.design : null;
    const layers = design && Array.isArray(design.layers) ? design.layers : [];
    return {
      engravingText: engraving
        ? layers
            .map((layer) =>
              isRecord(layer) && layer.type === 'text' ? stringValue(layer.text) : 'Slika / logo'
            )
            .join(' · ')
        : '',
      name: stringValue(record.name) || 'Proizvod',
      brand: stringValue(record.brand),
      quantity,
      price,
      total: price * quantity,
      image: safeImageUrl(stringValue(record.image) || stringValue(record.thumb))
    };
  });
}

function statusPresentation(status: string): StatusPresentation {
  switch (status) {
    case 'Na čekanju':
      return {
        title: 'Porudžbina je primljena',
        description: 'Primili smo porudžbinu i uskoro prelazimo na njenu obradu.',
        color: '#b45309'
      };
    case 'U obradi':
      return {
        title: 'Pripremamo porudžbinu',
        description: 'Artikli se proveravaju i porudžbina se pažljivo priprema za slanje.',
        color: '#2563eb'
      };
    case 'Poslato':
      return {
        title: 'Porudžbina je poslata',
        description: 'Porudžbina je predata kurirskoj službi i uskoro je na putu do vas.',
        color: '#7c3aed'
      };
    case 'Isporučeno':
      return {
        title: 'Porudžbina je isporučena',
        description: 'Porudžbina je uspešno isporučena. Hvala što kupujete u DajaShop-u.',
        color: '#15803d'
      };
    case 'Otkazano':
      return {
        title: 'Porudžbina je otkazana',
        description:
          'Porudžbina je otkazana. Za dodatne informacije odgovorite direktno na ovaj email.',
        color: '#b91c1c'
      };
    default:
      return {
        title: 'Status porudžbine je ažuriran',
        description:
          'Status porudžbine je ažuriran. Za dodatne informacije odgovorite direktno na ovaj email.',
        color: '#52525b'
      };
  }
}

function paymentLabel(paymentMethod: string): string {
  return paymentMethod === 'cod' ? 'Plaćanje pouzećem' : 'Plaćanje pri preuzimanju';
}

function formatOrderDate(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return 'Nije dostupan';
  return new Intl.DateTimeFormat('sr-RS', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Europe/Belgrade'
  }).format(date);
}

function emailLink(value: string): string {
  const email = rawEmailAddress(value);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return escapeHtml(value);
  return (
    '<a href="mailto:' +
    escapeHtml(email) +
    '" style="color:#18181b;text-decoration:underline">' +
    escapeHtml(email) +
    '</a>'
  );
}

function customerGreetingName(customer: Record<string, unknown>): string {
  const firstName = customerValue(customer, 'name').split(/\s+/)[0];
  return firstName ? serbianVocative(firstName) : 'kupče';
}

function serbianVocative(name: string): string {
  const normalized = name.toLocaleLowerCase('sr-RS');
  const specialForms: Record<string, string> = {
    aleksandar: 'Aleksandre',
    petar: 'Petre',
    vuk: 'Vuče'
  };
  if (specialForms[normalized]) return specialForms[normalized];

  // Most female and hypocoristic names ending in a retain their nominative
  // form. The common -ica pattern is the reliable exception: Milica → Milice.
  if (normalized.endsWith('ica')) return name.slice(0, -1) + 'e';
  if (/[aeiou]$/u.test(normalized)) return name;

  // These names are normally addressed unchanged despite ending in a consonant.
  if (new Set(['ines', 'doris', 'iris', 'nives']).has(normalized)) return name;

  // The standard masculine-consonant form covers Dejan → Dejane, Milan →
  // Milane and similar names, while the exceptions above prevent false forms.
  return name + 'e';
}

function customerName(customer: Record<string, unknown>): string {
  return (
    [customerValue(customer, 'name'), customerValue(customer, 'surname')]
      .filter(Boolean)
      .join(' ') || 'Kupac'
  );
}

function customerValue(customer: Record<string, unknown>, key: string): string {
  return stringValue(customer[key]);
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function nonNegativeNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function safeImageUrl(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function formatMoney(amount: number, currency: string): string {
  return new Intl.NumberFormat('sr-RS', {
    style: 'currency',
    currency: currency || 'RSD',
    maximumFractionDigits: 2
  }).format(amount);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    };
    return entities[character] ?? character;
  });
}

function orderLegalDocuments(order: OrderEmailPayload): LegalDocument[] {
  const snapshot = order.legalSnapshot;
  if (isRecord(snapshot) && Array.isArray(snapshot.documents)) {
    return snapshot.documents.filter(
      (doc): doc is LegalDocument =>
        isRecord(doc) && typeof doc.title === 'string' && Array.isArray(doc.sections)
    );
  }
  return [legalDocument('terms'), legalDocument('withdrawal')];
}
function legalOrderText(order: OrderEmailPayload): string {
  return orderLegalDocuments(order)
    .map((doc) =>
      [
        doc.title + ' (' + doc.updatedAt + ')',
        ...doc.sections.flatMap((section) => [section.title, ...section.body])
      ].join('\n\n')
    )
    .join('\n\n');
}
function legalOrderHtml(order: OrderEmailPayload): string {
  return (
    '<hr><p>Ova poruka potvrđuje prijem zahteva. O prihvatanju i slanju obavestićemo vas zasebno.</p>' +
    orderLegalDocuments(order)
      .map(
        (doc) =>
          '<h2>' +
          escapeHtml(doc.title) +
          ' (' +
          escapeHtml(doc.updatedAt) +
          ')</h2>' +
          doc.sections
            .map(
              (section) =>
                '<h3>' +
                escapeHtml(section.title) +
                '</h3>' +
                section.body.map((text) => '<p>' + escapeHtml(text) + '</p>').join('')
            )
            .join('')
      )
      .join('')
  );
}
