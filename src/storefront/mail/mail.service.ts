import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

/**
 * Parse a recipient list into unique, individually valid email addresses.
 *
 * Accepts a bare string (the usual env value, comma/semicolon/newline
 * separated) or a pre-split array. Malformed entries are dropped instead of
 * failing the whole notification, so one typo cannot stop admins being
 * alerted. Rejected entries are returned so the caller can log exactly what
 * was ignored.
 */
export function parseRecipientList(raw: unknown): {
  valid: string[];
  invalid: string[];
} {
  let parts: string[];
  if (Array.isArray(raw)) {
    parts = raw.map((value) => String(value));
  } else if (typeof raw === 'string') {
    parts = raw.split(/[,;\r\n]+/);
  } else {
    parts = [];
  }

  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const part of parts) {
    const candidate = part.trim();
    if (!candidate) continue;

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
      invalid.push(candidate);
      continue;
    }

    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(candidate);
  }

  return { valid, invalid };
}

function describeError(reason: unknown): string {
  if (reason instanceof Error) return reason.stack ?? reason.message;
  return String(reason);
}

@Injectable()
export class MailService {
  private readonly logger = new Logger('MailService');
  private readonly transporter: nodemailer.Transporter;
  private readonly from: string;
  private readonly priceRequestRecipients: string[];
  private readonly clientUrl: string;
  private readonly adminUrl: string;

  constructor(private readonly config: ConfigService) {
    const smtpFrom = this.config.get('SMTP_FROM') || this.config.get('SMTP_USER');
    this.from = `PFU2 <${smtpFrom}>`;

    // `??` so an explicitly empty PRICE_REQUEST_EMAILS disables the
    // notification, while an unset one falls back to the legacy ORDER_EMAIL.
    const { valid, invalid } = parseRecipientList(
      this.config.get('PRICE_REQUEST_EMAILS') ?? this.config.get('ORDER_EMAIL'),
    );
    this.priceRequestRecipients = valid;
    if (invalid.length) {
      this.logger.warn(
        `Ignoring ${invalid.length} malformed address(es) in ` +
          `PRICE_REQUEST_EMAILS/ORDER_EMAIL: ${invalid.join(', ')}`,
      );
    }

    this.clientUrl = this.config.get('CLIENT_URL') || 'http://localhost:3000';
    this.adminUrl =
      this.config.get('ADMIN_URL') || this.config.get('ADMIN_PANEL_URL') || 'https://swiftnfast.com';

    this.transporter = nodemailer.createTransport({
      host: this.config.get('SMTP_HOST'),
      port: Number(this.config.get('SMTP_PORT') || 465),
      secure: true,
      auth: {
        user: this.config.get('SMTP_USER'),
        pass: this.config.get('SMTP_PASS'),
      },
    });

    this.transporter.verify().then(() => {
      this.logger.log('SMTP transporter verified');
    }).catch((err) => {
      this.logger.error('SMTP transporter verification failed', err.stack);
    });
  }

  async sendOtpEmail(email: string, otp: string): Promise<void> {
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 20px;">
        <div style="background: #f8f9fa; border-radius: 8px; padding: 30px; text-align: center;">
          <h2 style="color: #333; margin-bottom: 20px;">Your PFU2 Verification Code</h2>
          <div style="background: #0d6efd; color: #fff; font-size: 32px; font-weight: bold;
                      padding: 15px 30px; border-radius: 8px; letter-spacing: 8px; display: inline-block;">
            ${otp}
          </div>
          <p style="color: #666; margin-top: 20px; font-size: 14px;">
            Your PFU2 verification code is shown above.<br/>
            This code is valid for 5 minutes. For your security, please do not share this code with anyone.
          </p>
        </div>
        <p style="color: #999; font-size: 12px; text-align: center; margin-top: 20px;">
          If you did not request this code, you can safely ignore this email.
        </p>
        <p style="color: #666; font-size: 13px; text-align: center; margin-top: 12px;">
          Best regards,<br/>Team PFU2
        </p>
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;">
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">PFU2 | Products from USA &amp; UK</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">International Shopping Made Easy</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Need assistance? We're here to help.</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Phone: 09678882888 | WhatsApp: 01613-333011</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Email: shop.pfu2@gmail.com | www.pfu2.com</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">House 56, Road 01, Block A, Niketan, Gulshan-1, Dhaka-1212, Bangladesh</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">This is an automated notification from PFU2.</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">© ${new Date().getFullYear()} PFU2. All rights reserved.</p>
      </div>`;

    try {
      await this.transporter.sendMail({
        from: this.from,
        to: email,
        subject: 'Your PFU2 Verification Code',
        html,
      });
      this.logger.log(`OTP email sent to ${email}`);
    } catch (err) {
      this.logger.error(`Failed to send OTP email to ${email}`, err.stack);
    }
  }

  async sendPriceRequestEmail(customerName: string, cartId: string): Promise<void> {
    const recipients = this.priceRequestRecipients;
    if (!recipients.length) {
      this.logger.warn(
        'No admin recipients configured (set PRICE_REQUEST_EMAILS or ORDER_EMAIL), ' +
          'skipping price request notification',
      );
      return;
    }

    const adminUrl = `${this.adminUrl}/dashboard/pfu2/carts`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 20px;">
        <div style="background: #f8f9fa; border-radius: 8px; padding: 30px;">
          <h2 style="color: #333; margin-bottom: 15px;">New Customer Price Request</h2>
          <p style="color: #555; font-size: 15px;">Hello Team,</p>
          <p style="color: #555; font-size: 15px;">
            <strong>${customerName}</strong> has submitted a new price request through the PFU2 website.
          </p>
          <p style="color: #555; font-size: 15px;">
            Please review the requested products and update the final prices through the admin portal at your earliest convenience.
          </p>
          <div style="text-align: center; margin: 25px 0;">
            <a href="${adminUrl}"
               style="background: #0d6efd; color: #fff; padding: 12px 30px; text-decoration: none;
                      border-radius: 6px; font-weight: bold; display: inline-block;">
              Review Price Request
            </a>
          </div>
          <p style="color: #999; font-size: 12px; text-align: center;">
            Cart Reference: ${cartId}
          </p>
          <p style="color: #666; font-size: 13px; text-align: center; margin-top: 12px;">
            Best regards,<br/>Team PFU2
          </p>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;">
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">PFU2 | Products from USA &amp; UK</p>
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">International Shopping Made Easy</p>
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Need assistance? We're here to help.</p>
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Phone: 09678882888 | WhatsApp: 01613-333011</p>
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Email: shop.pfu2@gmail.com | www.pfu2.com</p>
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">House 56, Road 01, Block A, Niketan, Gulshan-1, Dhaka-1212, Bangladesh</p>
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">This is an automated notification from PFU2.</p>
          <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">© ${new Date().getFullYear()} PFU2. All rights reserved.</p>
        </div>
      </div>`;

    // One SMTP send per recipient so a single bad address cannot block the
    // others. allSettled never rejects, keeping this method non-throwing.
    const results = await Promise.allSettled(
      recipients.map((to) =>
        this.transporter.sendMail({
          from: this.from,
          to,
          subject: 'New Customer Price Request | PFU2',
          html,
        }),
      ),
    );

    let sent = 0;
    results.forEach((result, index) => {
      const to = recipients[index];
      if (result.status === 'fulfilled') {
        sent += 1;
        this.logger.log(`Price request email sent to ${to}`);
      } else {
        this.logger.error(
          `Failed to send price request email to ${to}: ${describeError(result.reason)}`,
        );
      }
    });

    if (sent < recipients.length) {
      this.logger.warn(
        `Price request notification partially delivered: ${sent}/${recipients.length} recipient(s)`,
      );
    }
  }

  async sendPriceUpdatedEmail(
    email: string,
    customerName: string,
    cartId: string,
  ): Promise<void> {
    const cartUrl = `${this.clientUrl}/cart`;
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
      </head>
      <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: Arial, sans-serif;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
          <tr>
            <td align="center">
              <table width="480" cellpadding="0" cellspacing="0" style="background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                <!-- Header -->
                <tr>
                  <td style="background: linear-gradient(135deg, #1f2937, #374151); padding: 30px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 700;">PFU2</h1>
                    <p style="color: #9ca3af; margin: 5px 0 0 0; font-size: 13px;">Price Update Notification</p>
                  </td>
                </tr>
                <!-- Status Badge -->
                <tr>
                  <td style="padding: 30px 30px 0 30px; text-align: center;">
                    <div style="display: inline-block; background: #22c55e15; border: 2px solid #22c55e; border-radius: 50px; padding: 12px 30px;">
                      <span style="font-size: 20px; margin-right: 8px;">✓</span>
                      <span style="color: #22c55e; font-size: 16px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;">Price Updated</span>
                    </div>
                  </td>
                </tr>
                <!-- Content -->
                <tr>
                  <td style="padding: 25px 30px;">
                    <p style="color: #374151; font-size: 16px; margin: 0 0 10px 0;">Dear <strong>${customerName}</strong>,</p>
                    <p style="color: #6b7280; font-size: 15px; line-height: 1.6; margin: 0 0 12px 0;">Great news! Our team has reviewed your requested products and updated the final prices.</p>
                    <p style="color: #6b7280; font-size: 15px; line-height: 1.6; margin: 0 0 20px 0;">You can now review your updated quote and proceed with placing your order.</p>
                    <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 15px; margin: 20px 0;">
                      <p style="margin: 0; color: #166534; font-size: 14px;">If you have any questions or need assistance, our support team will be happy to help. Thank you for choosing PFU2. We look forward to bringing your favourite products from the USA and UK right to your doorstep.</p>
                    </div>
                  </td>
                </tr>
                <!-- CTA Button -->
                <tr>
                  <td style="padding: 0 30px 30px 30px; text-align: center;">
                    <a href="${cartUrl}" style="display: inline-block; background: #22c55e; color: #ffffff; padding: 14px 40px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 15px;">Review Prices &amp; Place Order</a>
                  </td>
                </tr>
                <!-- Divider -->
                <tr>
                  <td style="padding: 0 30px;">
                    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 0;">
                  </td>
                </tr>
                <!-- Footer -->
                <tr>
                  <td style="padding: 20px 30px; text-align: center;">
                    <p style="color: #6b7280; font-size: 13px; margin: 0 0 6px 0;">Best regards,</p>
                    <p style="color: #6b7280; font-size: 13px; margin: 0;">Team PFU2</p>
                  </td>
                </tr>
                <!-- Contact Footer -->
                <tr>
                  <td style="padding: 0 30px 20px 30px; text-align: center; border-top: 1px solid #e5e7eb;">
                    <p style="color: #9ca3af; font-size: 11px; margin: 15px 0 3px 0;">PFU2 | Products from USA &amp; UK</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">International Shopping Made Easy</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Need assistance? We're here to help.</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Phone: 09678882888 | WhatsApp: 01613-333011</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Email: shop.pfu2@gmail.com | www.pfu2.com</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">House 56, Road 01, Block A, Niketan, Gulshan-1, Dhaka-1212, Bangladesh</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">This is an automated notification from PFU2.</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">© ${new Date().getFullYear()} PFU2. All rights reserved.</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>`;

    try {
      await this.transporter.sendMail({
        from: this.from,
        to: email,
        subject: `Your Final Prices Are Ready! | PFU2`,
        html,
      });
      this.logger.log(`Price updated email sent to ${email} for cart ${cartId}`);
    } catch (err) {
      this.logger.error(`Failed to send price updated email to ${email}`, err.stack);
    }
  }

  async sendPasswordResetEmail(email: string, resetToken: string): Promise<void> {
    const resetUrl = `${this.clientUrl}/auth/reset-password?token=${resetToken}`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 20px;">
        <div style="background: #f8f9fa; border-radius: 8px; padding: 30px;">
          <h2 style="color: #333; margin-bottom: 15px;">Reset Your PFU2 Password</h2>
          <p style="color: #555; font-size: 15px;">Hello,</p>
          <p style="color: #555; font-size: 15px;">
            We received a request to reset the password for your PFU2 account. Please click the button below to create a new password.
          </p>
          <div style="text-align: center; margin: 25px 0;">
            <a href="${resetUrl}"
               style="background: #dc3545; color: #fff; padding: 12px 30px; text-decoration: none;
                      border-radius: 6px; font-weight: bold; display: inline-block;">
              Reset My Password
            </a>
          </div>
          <p style="color: #666; font-size: 13px;">
            For your security, this link will expire in 15 minutes.<br/>
            If you did not request a password reset, you can safely ignore this email. Your existing password will remain unchanged.
          </p>
          <p style="color: #666; font-size: 13px; margin-top: 12px;">
            Best regards,<br/>Team PFU2
          </p>
        </div>
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;">
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">PFU2 | Products from USA &amp; UK</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">International Shopping Made Easy</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Need assistance? We're here to help.</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Phone: 09678882888 | WhatsApp: 01613-333011</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Email: shop.pfu2@gmail.com | www.pfu2.com</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">House 56, Road 01, Block A, Niketan, Gulshan-1, Dhaka-1212, Bangladesh</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">This is an automated notification from PFU2.</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">© ${new Date().getFullYear()} PFU2. All rights reserved.</p>
      </div>`;

    try {
      await this.transporter.sendMail({
        from: this.from,
        to: email,
        subject: 'Reset Your PFU2 Password',
        html,
      });
      this.logger.log(`Password reset email sent to ${email}`);
    } catch (err) {
      this.logger.error(`Failed to send password reset email to ${email}`, err.stack);
    }
  }

  async sendOrderConfirmationEmail(
    email: string,
    orderNumber: string,
    totalPrice: string,
    customerName: string = 'Customer',
  ): Promise<void> {
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 20px;">
        <div style="background: #f8f9fa; border-radius: 8px; padding: 30px;">
          <h2 style="color: #28a745; margin-bottom: 15px;">Thank You for Your Order!</h2>
          <p style="color: #555; font-size: 15px;">Dear <strong>${customerName}</strong>,</p>
          <p style="color: #555; font-size: 15px;">
            Thank you for shopping with PFU2. Your order has been placed successfully, and our team will review it and take care of the next steps.
          </p>
          <div style="background: #fff; border: 1px solid #dee2e6; border-radius: 6px; padding: 15px; margin: 20px 0;">
            <p style="margin: 5px 0;"><strong>Order Number:</strong> #${orderNumber}</p>
            <p style="margin: 5px 0;"><strong>Order Total:</strong> ৳${totalPrice}</p>
          </div>
          <p style="color: #666; font-size: 13px;">
            You can view your order details and track its progress through your PFU2 account. We will keep you updated throughout your order journey.
          </p>
          <p style="color: #666; font-size: 13px;">
            Thank you for trusting PFU2 with your international shopping needs.
          </p>
          <div style="text-align: center; margin: 25px 0;">
            <a href="${this.clientUrl}/trackorder/${encodeURIComponent(orderNumber)}"
               style="background: #28a745; color: #fff; padding: 12px 30px; text-decoration: none;
                      border-radius: 6px; font-weight: bold; display: inline-block;">
              Track My Order
            </a>
          </div>
          <p style="color: #666; font-size: 13px; margin-top: 12px;">
            Best regards,<br/>Team PFU2
          </p>
        </div>
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;">
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">PFU2 | Products from USA &amp; UK</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">International Shopping Made Easy</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Need assistance? We're here to help.</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Phone: 09678882888 | WhatsApp: 01613-333011</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">Email: shop.pfu2@gmail.com | www.pfu2.com</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">House 56, Road 01, Block A, Niketan, Gulshan-1, Dhaka-1212, Bangladesh</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">This is an automated notification from PFU2.</p>
        <p style="color: #999; font-size: 11px; text-align: center; margin: 5px 0;">© ${new Date().getFullYear()} PFU2. All rights reserved.</p>
      </div>`;

    try {
      await this.transporter.sendMail({
        from: this.from,
        to: email,
        subject: `Order Confirmation #${orderNumber} - PFU2`,
        html,
      });
      this.logger.log(`Order confirmation email sent to ${email} for order ${orderNumber}`);
    } catch (err) {
      this.logger.error(`Failed to send order confirmation email to ${email}`, err.stack);
    }
  }

  async sendOrderStatusUpdateEmail(
    email: string,
    orderNumber: string,
    customerName: string,
    status: string,
    totalPrice?: number,
    productName?: string,
    productImageUrl?: string,
  ): Promise<void> {
    const statusConfig: Record<string, { color: string; icon: string; message: string; title: string }> = {
      Pending: { color: '#f59e0b', icon: '⏳', title: 'Order Received', message: "We've received your order. Our team is reviewing the details and will update you shortly." },
      PENDING: { color: '#f59e0b', icon: '⏳', title: 'Order Received', message: "We've received your order. Our team is reviewing the details and will update you shortly." },
      Confirmed: { color: '#3b82f6', icon: '✓', title: 'Confirmed', message: 'Your order has been confirmed. Our team will now proceed with the next steps.' },
      CONFIRMED: { color: '#3b82f6', icon: '✓', title: 'Confirmed', message: 'Your order has been confirmed. Our team will now proceed with the next steps.' },
      Processing: { color: '#8b5cf6', icon: '⚙', title: 'Processing', message: "Our team is processing your order. We'll keep you updated as it progresses." },
      PROCESSING: { color: '#8b5cf6', icon: '⚙', title: 'Processing', message: "Our team is processing your order. We'll keep you updated as it progresses." },
      Purchased: { color: '#10b981', icon: '🛒', title: 'Purchased', message: "Great news! Your product has been purchased from the retailer. We'll notify you once it reaches our overseas warehouse." },
      purchased: { color: '#10b981', icon: '🛒', title: 'Purchased', message: "Great news! Your product has been purchased from the retailer. We'll notify you once it reaches our overseas warehouse." },
      USWAREHOUSE: { color: '#10b981', icon: '🏬', title: 'Received at US Warehouse', message: 'Your product has arrived at our USA warehouse and is awaiting preparation for shipment to Bangladesh.' },
      CARGO: { color: '#0ea5e9', icon: '✈', title: 'On the Way to Dhaka', message: "Your product is on its way to Bangladesh. We're getting closer to bringing it to your doorstep!" },
      DHAKAAIRPORT: { color: '#f59e0b', icon: '🛃', title: 'Customs Clearance', message: "Your shipment is undergoing customs clearance in Bangladesh. We'll notify you once it is cleared and received at our Dhaka office." },
      BDOFFICE: { color: '#6366f1', icon: '🏢', title: 'Received at Dhaka Office', message: 'Great news! Your product has arrived at our Dhaka office. Our team will coordinate the next steps for delivery.' },
      'Ready To Deliver': { color: '#6366f1', icon: '📦', title: 'Ready for Delivery', message: 'Your order is ready for delivery. Our team will arrange dispatch or contact you if any further information is required.' },
      Shipped: { color: '#0ea5e9', icon: '🚚', title: 'Shipped', message: 'Your order has been dispatched and is on its way to your delivery address.' },
      SHIPPED: { color: '#0ea5e9', icon: '🚚', title: 'Shipped', message: 'Your order has been dispatched and is on its way to your delivery address.' },
      Delivered: { color: '#22c55e', icon: '🎉', title: 'Delivered', message: 'Your order has been delivered. Thank you for shopping with PFU2. We hope you enjoy your purchase!' },
      FULL_DELIVERED: { color: '#22c55e', icon: '🎉', title: 'Delivered', message: 'Your order has been delivered. Thank you for shopping with PFU2. We hope you enjoy your purchase!' },
      PARTIAL_DELIVERED: { color: '#22c55e', icon: '🎉', title: 'Partially Delivered', message: "Some items from your order have been delivered. We'll keep you updated on the remaining items." },
      Cancelled: { color: '#ef4444', icon: '✕', title: 'Cancelled', message: 'Your order has been cancelled. Please contact our support team if you have any questions or need assistance.' },
      CANCELLED: { color: '#ef4444', icon: '✕', title: 'Cancelled', message: 'Your order has been cancelled. Please contact our support team if you have any questions or need assistance.' },
      cancelled: { color: '#ef4444', icon: '✕', title: 'Cancelled', message: 'Your order has been cancelled. Please contact our support team if you have any questions or need assistance.' },
      stockout: { color: '#ef4444', icon: '⚠', title: 'Out of Stock', message: "We're sorry, but one or more of your requested products are currently unavailable. Our team will contact you to discuss the available options." },
    };

    const config = statusConfig[status] || { color: '#6b7280', icon: '📋', title: 'General Status Update', message: 'There is a new update regarding your order. Please visit your PFU2 account for the latest details.' };
    const trackUrl = `${this.clientUrl}/trackorder/${encodeURIComponent(orderNumber)}`;
    const itemRow = productName
      ? `<p style="margin: 5px 0; font-size: 14px; color: #555;"><strong>Item:</strong> ${productName}</p>`
      : '';
    const totalRow = totalPrice
      ? `<p style="margin: 5px 0; font-size: 14px; color: #555;"><strong>Total:</strong> ৳${totalPrice.toLocaleString()}</p>`
      : '';
    const detailRows = `${itemRow}${totalRow}`;
    const priceSection = detailRows
      ? `<div style="background: #fff; border: 1px solid #dee2e6; border-radius: 8px; padding: 15px; margin: 20px 0;">${detailRows}</div>`
      : '';

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
      </head>
      <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: Arial, sans-serif;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
          <tr>
            <td align="center">
              <table width="480" cellpadding="0" cellspacing="0" style="background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                <!-- Header -->
                <tr>
                  <td style="background: linear-gradient(135deg, #1f2937, #374151); padding: 30px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 700;">PFU2</h1>
                    <p style="color: #9ca3af; margin: 5px 0 0 0; font-size: 13px;">Order Update Notification</p>
                  </td>
                </tr>
                <!-- Status Badge -->
                <tr>
                  <td style="padding: 30px 30px 0 30px; text-align: center;">
                    <div style="display: inline-block; background: ${config.color}15; border: 2px solid ${config.color}; border-radius: 50px; padding: 12px 30px;">
                      <span style="font-size: 20px; margin-right: 8px;">${config.icon}</span>
                      <span style="color: ${config.color}; font-size: 16px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;">${config.title}</span>
                    </div>
                  </td>
                </tr>
                <!-- Content -->
                <tr>
                  <td style="padding: 25px 30px;">
                    <p style="color: #374151; font-size: 16px; margin: 0 0 10px 0;">Dear <strong>${customerName}</strong>,</p>
                    <p style="color: #6b7280; font-size: 15px; line-height: 1.6; margin: 0 0 15px 0;">We have an update regarding your PFU2 order.</p>
                    <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 15px; margin: 0 0 20px 0;">
                      <p style="margin: 5px 0; font-size: 14px; color: #555;"><strong>Order Number:</strong> #${orderNumber}</p>
                      <p style="margin: 5px 0; font-size: 14px; color: #555;"><strong>Current Status:</strong> ${config.title}</p>
                    </div>
                    <p style="color: #6b7280; font-size: 15px; line-height: 1.6; margin: 0 0 20px 0;">${config.message}</p>
                    ${priceSection}
                    <p style="color: #6b7280; font-size: 15px; line-height: 1.6; margin: 0 0 8px 0;">You can track your order and view the latest updates by clicking the button below.</p>
                    <p style="color: #6b7280; font-size: 15px; line-height: 1.6; margin: 0;">If you have any questions, our support team is always happy to assist you. Thank you for choosing PFU2.</p>
                  </td>
                </tr>
                <!-- CTA Button -->
                <tr>
                  <td style="padding: 0 30px 30px 30px; text-align: center;">
                    <a href="${trackUrl}" style="display: inline-block; background: ${config.color}; color: #ffffff; padding: 14px 40px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 15px;">Track My Order</a>
                  </td>
                </tr>
                <!-- Divider -->
                <tr>
                  <td style="padding: 0 30px;">
                    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 0;">
                  </td>
                </tr>
                <!-- Footer -->
                <tr>
                  <td style="padding: 20px 30px; text-align: center;">
                    <p style="color: #6b7280; font-size: 13px; margin: 0 0 6px 0;">Best regards,</p>
                    <p style="color: #6b7280; font-size: 13px; margin: 0;">Team PFU2</p>
                  </td>
                </tr>
                <!-- Contact Footer -->
                <tr>
                  <td style="padding: 0 30px 20px 30px; text-align: center; border-top: 1px solid #e5e7eb;">
                    <p style="color: #9ca3af; font-size: 11px; margin: 15px 0 3px 0;">PFU2 | Products from USA &amp; UK</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">International Shopping Made Easy</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Need assistance? We're here to help.</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Phone: 09678882888 | WhatsApp: 01613-333011</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Email: shop.pfu2@gmail.com | www.pfu2.com</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">House 56, Road 01, Block A, Niketan, Gulshan-1, Dhaka-1212, Bangladesh</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">This is an automated notification from PFU2.</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">© ${new Date().getFullYear()} PFU2. All rights reserved.</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>`;

    const mailOptions = {
      from: this.from,
      to: email,
      subject: `${config.title} – Order #${orderNumber} | PFU2`,
      html,
    };
    const attachments = productImageUrl
      ? [
          {
            filename: 'purchased-product.jpg',
            path: productImageUrl,
          },
        ]
      : undefined;

    try {
      await this.transporter.sendMail({ ...mailOptions, attachments });
      this.logger.log(`Order status update email sent to ${email} for order ${orderNumber}`);
    } catch (err) {
      // A broken/expired image URL must never block the status email itself.
      if (attachments) {
        try {
          await this.transporter.sendMail(mailOptions);
          this.logger.warn(
            `Order status email sent to ${email} without attachment (image fetch failed)`,
          );
          return;
        } catch (retryErr) {
          this.logger.error(
            `Failed to send order status update email to ${email}`,
            retryErr.stack,
          );
          return;
        }
      }
      this.logger.error(`Failed to send order status update email to ${email}`, err.stack);
    }
  }

  /**
   * Customer alert for an admin Hold / Cancel / Reopen action on a single
   * line of a requested cart or quote (the admin price queue).
   */
  async sendCartItemStatusEmail(
    email: string,
    customerName: string,
    productName: string,
    status: string,
    opts: { reason?: string; kind?: string } = {},
  ): Promise<void> {
    const key = String(status || '')
      .trim()
      .toUpperCase();
    const config: Record<
      string,
      {
        color: string;
        icon: string;
        title: string;
        message: string;
        cta: string;
      }
    > = {
      CANCELLED: {
        color: '#ef4444',
        icon: '✕',
        title: 'Item Cancelled',
        message:
          'One of the items in your request cannot be fulfilled and has been cancelled. The rest of your request is unaffected.',
        cta: 'View My Cart',
      },
      HOLD: {
        color: '#f59e0b',
        icon: '⏳',
        title: 'Item On Hold',
        message:
          'One of the items in your request is temporarily unavailable. We will update you as soon as it is back.',
        cta: 'View My Cart',
      },
      PENDING: {
        color: '#22c55e',
        icon: '✓',
        title: 'Item Available Again',
        message:
          'Good news - one of the items in your request is available again. You can continue from your cart.',
        cta: 'Continue My Request',
      },
    };
    const conf = config[key] || {
      color: '#6b7280',
      icon: '📋',
      title: 'Item Updated',
      message: 'The status of an item in your request has been updated.',
      cta: 'View My Cart',
    };

    const reason = (opts.reason || '').trim();
    const reasonSection = reason
      ? `<div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 15px; margin: 20px 0;">
           <p style="margin: 0; color: #991b1b; font-size: 14px;"><strong>Reason:</strong> ${reason}</p>
         </div>`
      : '';
    const targetUrl = `${this.clientUrl}/${
      opts.kind === 'quote' ? 'quote' : 'cart'
    }`;
    const subjectName = productName
      ? productName.length > 40
        ? `${productName.slice(0, 37)}...`
        : productName
      : 'Your item';
    const message =
      key === 'CANCELLED'
        ? `"${subjectName}" in your request cannot be fulfilled and has been cancelled. The rest of your request is unaffected.`
        : conf.message;

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
      </head>
      <body style="margin: 0; padding: 0; background-color: #f3f4f6; font-family: Arial, sans-serif;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f3f4f6; padding: 40px 20px;">
          <tr>
            <td align="center">
              <table width="480" cellpadding="0" cellspacing="0" style="background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                <!-- Header -->
                <tr>
                  <td style="background: linear-gradient(135deg, #1f2937, #374151); padding: 30px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 700;">PFU2</h1>
                    <p style="color: #9ca3af; margin: 5px 0 0 0; font-size: 13px;">Request Item Update</p>
                  </td>
                </tr>
                <!-- Status Badge -->
                <tr>
                  <td style="padding: 30px 30px 0 30px; text-align: center;">
                    <div style="display: inline-block; background: ${conf.color}15; border: 2px solid ${conf.color}; border-radius: 50px; padding: 12px 30px;">
                      <span style="font-size: 20px; margin-right: 8px;">${conf.icon}</span>
                      <span style="color: ${conf.color}; font-size: 16px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;">${conf.title}</span>
                    </div>
                  </td>
                </tr>
                <!-- Content -->
                <tr>
                  <td style="padding: 25px 30px;">
                    <p style="color: #374151; font-size: 16px; margin: 0 0 10px 0;">Dear <strong>${customerName}</strong>,</p>
                    <p style="color: #6b7280; font-size: 15px; line-height: 1.6; margin: 0 0 20px 0;">${message}</p>
                    <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 15px; margin: 20px 0;">
                      <p style="margin: 0 0 5px 0; font-size: 14px; color: #555;"><strong>Item:</strong> ${subjectName}</p>
                    </div>
                    ${reasonSection}
                  </td>
                </tr>
                <!-- CTA Button -->
                <tr>
                  <td style="padding: 0 30px 30px 30px; text-align: center;">
                    <a href="${targetUrl}" style="display: inline-block; background: ${conf.color}; color: #ffffff; padding: 14px 40px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 15px;">${conf.cta}</a>
                  </td>
                </tr>
                <!-- Divider -->
                <tr>
                  <td style="padding: 0 30px;">
                    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 0;">
                  </td>
                </tr>
                <!-- Footer -->
                <tr>
                  <td style="padding: 20px 30px; text-align: center;">
                    <p style="color: #6b7280; font-size: 13px; margin: 0 0 6px 0;">Best regards,</p>
                    <p style="color: #6b7280; font-size: 13px; margin: 0;">Team PFU2</p>
                  </td>
                </tr>
                <!-- Contact Footer -->
                <tr>
                  <td style="padding: 0 30px 20px 30px; text-align: center; border-top: 1px solid #e5e7eb;">
                    <p style="color: #9ca3af; font-size: 11px; margin: 15px 0 3px 0;">PFU2 | Products from USA &amp; UK</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">International Shopping Made Easy</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Need assistance? We're here to help.</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Phone: 09678882888 | WhatsApp: 01613-333011</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">Email: shop.pfu2@gmail.com | www.pfu2.com</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">House 56, Road 01, Block A, Niketan, Gulshan-1, Dhaka-1212, Bangladesh</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">This is an automated notification from PFU2.</p>
                    <p style="color: #9ca3af; font-size: 11px; margin: 3px 0;">© ${new Date().getFullYear()} PFU2. All rights reserved.</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>`;

    try {
      await this.transporter.sendMail({
        from: this.from,
        to: email,
        subject: `${conf.title} - ${subjectName} - PFU2`,
        html,
      });
      this.logger.log(
        `Cart item status email (${key}) sent to ${email} for "${subjectName}"`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to send cart item status email to ${email}`,
        err.stack,
      );
    }
  }
}
