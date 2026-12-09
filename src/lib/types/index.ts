// ═══════════════════════════════════════════════════════════
// 🏗️  Core TypeScript Types — Multi-Tenant SaaS
// ═══════════════════════════════════════════════════════════

// ── Tenant (Client Business) ──
export interface Tenant {
  id: string;
  business_name: string;
  business_type: string;
  business_phone: string | null;
  business_address: string | null;
  business_website: string | null;
  business_email: string | null;
  logo_url: string | null;

  // Bot
  bot_name: string;
  bot_personality: string;
  welcome_message: string | null;
  welcome_image_url: string | null;
  welcome_offer: string | null;
  usps: string[];
  working_hours: Record<string, string>;

  // WhatsApp
  wa_phone_number_id: string | null;
  wa_access_token: string | null;
  wa_business_account_id: string | null;
  wa_waba_id: string | null;
  wa_app_secret: string | null;
  wa_verify_token: string;
  wa_webhook_verified: boolean;
  wa_token_expired: boolean;
  // Coexistence: run the WhatsApp Business app (phone) AND the Cloud API on the
  // same number. 'cloud_api' (default) = number lives on the API only.
  wa_mode: 'cloud_api' | 'coexistence';
  // When true, an owner reply from the phone soft-pauses the AI for that chat.
  coexistence_auto_pause: boolean;
  coexistence_connected_at: string | null;

  // Instagram
  ig_access_token: string | null;
  ig_page_id: string | null;

  // Shopify
  shopify_store_url: string | null;
  shopify_access_token: string | null;
  shopify_webhook_secret: string | null;
  // Order-confirmation-request flow (Confirm/Cancel/Change Details buttons).
  // Off by default per tenant. See src/lib/shopify/notify.ts.
  shopify_order_confirmation_enabled?: boolean;
  // Per-tenant override text for the 5 free-form confirm/cancel/change-details
  // replies. Keys: confirm, cancel, change_request, change_received,
  // change_reminder. Falls back to platform defaults when unset.
  // See src/lib/shopify/orderConfirmationCopy.ts.
  shopify_order_confirmation_copy?: Record<string, string> | null;

  // Billing
  plan: Plan;
  plan_status: PlanStatus;
  razorpay_customer_id: string | null;
  razorpay_subscription_id: string | null;
  trial_ends_at: string;

  // Usage
  messages_used_this_month: number;
  ai_conversations_this_month: number;
  message_limit: number;
  ai_conversation_limit: number;
  current_billing_period_start: string;

  // Staff
  staff_phone: string | null;
  staff_name: string | null;
  manager_phone: string | null;
  notify_phone?: string | null;
  staff_email: string | null;
  // Custom message sent to staff on WhatsApp when a customer escalates.
  // Supports variables: {{customer_name}} {{customer_phone}} {{reason}} {{message}} {{business_name}}
  // Falls back to the platform default if null.
  escalation_alert_template: string | null;
  // Custom message sent to staff on WhatsApp when a booking is confirmed.
  // Supports variables: {{customer_name}} {{customer_phone}} {{guest_count}} {{date}} {{time}} {{table}} {{reservation_id}} {{business_name}} {{special_requests}}
  // Falls back to the platform default if null.
  booking_alert_template: string | null;
  default_lead_assignee_id: string | null;
  lead_assigned_email_template: string | null;
  escalation_enabled: boolean;
  escalation_keywords: string[];
  escalation_reply: string | null;
  // When true, overrides the platform default and tells the AI to escalate
  // (shouldEscalate=true) even for plain "I don't know" answers, not just
  // explicit human-handoff requests. Off by default for all tenants.
  escalate_on_unanswered?: boolean | null;

  // Follow-up Config
  followup_30min: boolean;
  followup_3hr: boolean;
  followup_24hr: boolean;
  followup_7day: boolean;
  escalation_timeout_mins: number;
  // Hours after last outbound before an inactive bot_paused conversation
  // auto-resumes on the next inbound. null = never (default).
  // Migration: 20260824_bot_paused_auto_resume.sql
  bot_paused_auto_resume_hours?: number | null;

  // Lead Scoring
  hot_keywords: string[];
  warm_keywords: string[];

  // Custom FAQs (Fix #7)
  custom_faqs: Array<{ question: string; answer: string }>;

  // Custom Prompt (Staff Guidelines)
  system_prompt?: string | null;

  // AI Behavior Controls (migration 20260618)
  bot_language_mode?: 'auto' | 'english' | 'hindi' | null;
  response_length?: 'short' | 'medium' | 'detailed' | null;
  prohibited_topics?: string[] | null;
  always_mention_rules?: Array<{ topic: string; mention: string }> | null;
  competitors?: string[] | null;
  competitor_deflection_reply?: string | null;

  // Media Rules (migration 20260719)
  media_rules?: Array<{ topic: string; docIds: string[] }> | null;

  // Off-Hours Config (Fix #8)
  off_hours_enabled: boolean;        // master on/off switch for the automatic off-hours reply
  off_hours_message: string | null;
  off_hours_capture_lead: boolean;

  // Service-disabled kill switch (migration 20260720)
  service_disabled?: boolean | null;
  service_disabled_message?: string | null;

  // Meta
  is_active: boolean;
  onboarding_completed: boolean;
  lead_assignment_counter?: number | null;
  outbound_webhook_url?: string | null;
  short_code?: string | null;
  created_at: string;
  updated_at: string;
}

export type Plan = 'starter' | 'growth' | 'pro' | 'enterprise';
export type PlanStatus = 'trialing' | 'active' | 'past_due' | 'cancelled' | 'suspended';

// ── User (Dashboard login) ──
export interface User {
  id: string;
  tenant_id: string;
  auth_id: string | null;
  email: string;
  full_name: string | null;
  avatar_url: string | null;
  role: UserRole;
  is_sales_agent: boolean;
  is_platform_admin: boolean;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export type UserRole = 'owner' | 'admin' | 'manager' | 'staff' | 'viewer';

// ── Lead (Customer contact) ──
export interface Lead {
  id: string;
  tenant_id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  channel: Channel;
  source_detail: string | null;
  enquiry_type: string | null;
  guest_count: string | null;
  date_requested: string | null;
  occasion: string | null;
  lead_status: LeadStatus;   // effective status (manual_status wins if set)
  auto_status: LeadStatus | null;    // engine's recommendation
  manual_status: LeadStatus | null;  // sales team override
  manual_status_at: string | null;
  lead_score: number;
  buying_signals: string[];
  negative_signals: string[];
  score_breakdown: Record<string, { label: string; points: number; category: string }>;
  scoring_reasoning: string | null;
  last_activity_at: string | null;
  staff_assigned: string | null;
  notes: string | null;
  shopify_customer_id: string | null;
  total_order_value: number;
  first_message_at: string;
  last_message_at: string;
  converted_at: string | null;
  created_at: string;
  updated_at: string;
}

export type Channel = 'whatsapp' | 'instagram_dm' | 'instagram_comment' | 'shopify' | 'website' | 'manual';
export type LeadStatus = 'new' | 'hot' | 'warm' | 'cold' | 'qualified' | 'converted' | 'lost' | 'interested';

// ── Conversation ──
export interface Conversation {
  id: string;
  tenant_id: string;
  lead_id: string | null;
  channel: string;
  sender_id: string;
  sender_name: string | null;
  current_step: string;
  flow_type: string | null;
  context: ConversationContext;
  is_active: boolean;
  bot_paused: boolean;
  escalated: boolean;
  escalated_at: string | null;
  escalation_reason: string | null;
  ai_model_used: string;
  ai_tokens_used: number;
  message_count: number;
  last_message_at: string;
  created_at: string;
}

export interface ConversationContext {
  name?: string;
  phone?: string;
  email?: string;
  enquiry_type?: string;
  guest_count?: string;
  date_requested?: string;
  occasion?: string;
  event_type?: string;
  company_name?: string;
  lead_status?: string;
  notes?: string;
  channel?: string;
  instagram_id?: string;
  from_comment?: boolean;
  [key: string]: unknown;
}

// ── Message ──
export interface Message {
  id: string;
  tenant_id: string;
  conversation_id: string;
  direction: 'inbound' | 'outbound';
  content: string;
  message_type: MessageType;
  wa_message_id: string | null;
  channel: string;
  sender_id: string | null;
  status: MessageStatus;
  error_message: string | null;
  ai_generated: boolean;
  ai_latency_ms: number | null;
  created_at: string;
  // Media / Attachment fields (nullable — only set for media messages)
  media_url?: string | null;
  file_name?: string | null;
  file_size?: number | null;
  mime_type?: string | null;
  media_caption?: string | null;
  // Duration in seconds for voice/audio messages (added 20260701)
  duration_secs?: number | null;
  reply_to_message_id?: string | null;
  reaction?: string | null;
  // Coexistence: 'whatsapp_app' = the owner sent this from the WhatsApp Business
  // app on their phone (echo); NULL/'api' = sent via the Cloud API (Fourvia Chat).
  sent_via?: string | null;
  // True for messages backfilled by the coexistence `history` webhook.
  is_historical?: boolean | null;
  metadata?: InteractiveMetadata | null;
  raw_webhook?: Record<string, unknown> | null;
}

// ── Interactive metadata (discriminated union) ──
export interface InteractiveButton { id: string; title: string }
export interface InteractiveListRow { id: string; title: string; description?: string }
export interface InteractiveListSection { title?: string; rows: InteractiveListRow[] }

export interface InteractiveButtonMeta {
  interactive_type: 'button';
  buttons: InteractiveButton[];
  header?: string | { type: 'text' | 'image' | 'video' | 'document'; text?: string; url?: string };
  footer?: string;
  _selectedId?: string;
}

export interface InteractiveListMeta {
  interactive_type: 'list';
  list_button: string;
  sections: InteractiveListSection[];
  header?: string | { type: 'text' | 'image' | 'video' | 'document'; text?: string; url?: string };
  footer?: string;
  _selectedId?: string;
}

export interface TemplateMeta {
  interactive_type: 'template';
  template_name: string;
  buttons?: Array<{ type: 'quick_reply' | 'url' | 'phone_number' | 'copy_code' | 'otp' | 'flow'; text: string; url?: string; phone_number?: string }>;
  header?: { type: 'text' | 'image' | 'video' | 'document'; text?: string; url?: string };
  footer?: string;
  _selectedId?: string;
  _selectedText?: string;
}

export interface FlowMeta {
  interactive_type: 'flow';
  flow_name?: string;
  flow_status?: 'sent' | 'completed' | 'expired';
}

export interface InboundReplyMeta {
  interactive_type?: undefined;
  selected_button_id?: string;
  selected_row_id?: string;
  reply_to_wa_message_id?: string;
}

// Operator attachments sent from the inbox (src/lib/media/outbound-media.server.ts).
// storage_path is the durable reference every send/retry works from.
export interface ChatMediaMeta {
  bucket: string;
  storage_path: string;
  send_as: 'image' | 'video' | 'audio' | 'document';
  attempts: number;
  stage: 'provider_upload' | 'sending' | 'sent' | 'failed';
  attempt_started_at: string;
  delivery_mode?: 'media_id' | 'link';
  provider_media_id?: string | null;
  provider_media_id_at?: string | null;
  last_error?: { code: string; stage: string; at: string } | null;
}

export interface MediaMessageMeta {
  interactive_type?: undefined;
  media: ChatMediaMeta;
}

export type InteractiveMetadata =
  | InteractiveButtonMeta
  | InteractiveListMeta
  | TemplateMeta
  | FlowMeta
  | InboundReplyMeta
  | MediaMessageMeta;

// Mirrors what the webhook actually stores: msg.type passes through for all media
// types, including 'voice' (WhatsApp voice notes) and 'sticker'.
export type MessageType = 'text' | 'interactive' | 'template' | 'image' | 'video' | 'audio' | 'voice' | 'sticker' | 'document' | 'location' | 'reaction';
export type MessageStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'failed';

// ── Follow-Up ──
export interface FollowUp {
  id: string;
  tenant_id: string;
  lead_id: string;
  conversation_id: string | null;
  follow_up_type: FollowUpType;
  scheduled_at: string;
  message: string | null;
  ai_generated: boolean;
  status: FollowUpStatus;
  sent_at: string | null;
  error_message: string | null;
  created_at: string;
}

export type FollowUpType = '30min' | '3hr' | '24hr' | '7day' | 'custom';
export type FollowUpStatus = 'pending' | 'sent' | 'cancelled' | 'failed';

// ── Booking ──
export interface Booking {
  id: string;
  tenant_id: string;
  lead_id: string | null;
  name: string;
  phone: string | null;
  email: string | null;
  booking_date: string | null;
  booking_time: string | null;
  guest_count: string | null;
  occasion: string | null;
  special_requests: string | null;
  status: BookingStatus;
  staff_assigned: string | null;
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
}

export type BookingStatus = 'pending' | 'confirmed' | 'cancelled' | 'completed' | 'no_show';

// ── Shopify Event ──
export interface ShopifyEvent {
  id: string;
  tenant_id: string;
  lead_id: string | null;
  event_type: ShopifyEventType;
  shopify_order_id: string | null;
  order_value: number | null;
  currency: string;
  cart_recovery_sent: boolean;
  cart_recovered: boolean;
  payload: Record<string, unknown>;
  created_at: string;
}

export type ShopifyEventType = 'order_created' | 'order_fulfilled' | 'order_cancelled' | 'cart_abandoned' | 'checkout_started';

// ── Analytics Event ──
export interface AnalyticsEvent {
  id: string;
  tenant_id: string;
  event_type: string;
  channel: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

// ═══════════════════════════════════════
// API Request/Response Types
// ═══════════════════════════════════════

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

// ── Dashboard Stats ──
export interface DashboardStats {
  totalLeads: number;
  newLeadsToday: number;
  activeConversations: number;
  confirmedBookings: number;
  conversionRate: string;
  messagesThisMonth: number;
  messageLimit: number;
  topChannel: string;
  peakHour: string;
  leadsByStatus: { status: string; count: number }[];
  leadsByChannel: { channel: string; count: number }[];
  dailyLeads: { date: string; count: number }[];
}

// ── Admin Stats ──
export interface AdminStats {
  totalTenants: number;
  activeTenants: number;
  totalLeads: number;
  totalMessages: number;
  mrr: number;
  trialConversions: number;
  churnRate: string;
  tenantsByPlan: { plan: string; count: number }[];
  revenueByMonth: { month: string; revenue: number }[];
}

// ── Plan Details ──
export const PLAN_DETAILS: Record<Plan, {
  name: string;
  price: number;
  messageLimit: number;
  aiConversationLimit: number;
  features: string[];
}> = {
  starter: {
    name: 'Starter',
    price: 2499,
    messageLimit: 1000,
    aiConversationLimit: 1000,
    features: ['1 WhatsApp number', 'AI-powered bot', 'Basic dashboard', 'Email support'],
  },
  growth: {
    name: 'Growth',
    price: 4999,
    messageLimit: 5000,
    aiConversationLimit: 5000,
    features: ['Everything in Starter', 'Shopify integration', 'Smart follow-ups', 'Advanced analytics', 'Priority support'],
  },
  pro: {
    name: 'Pro',
    price: 9999,
    messageLimit: 999999,
    aiConversationLimit: 999999,
    features: ['Everything in Growth', 'Unlimited conversations', 'Custom AI personality', 'Green tick assistance', 'Instagram automation', 'Dedicated support'],
  },
  enterprise: {
    name: 'Enterprise',
    price: 0, // Custom
    messageLimit: 999999,
    aiConversationLimit: 999999,
    features: ['Everything in Pro', 'Multi-location', 'Custom integrations', 'Dedicated account manager', 'SLA guarantee'],
  },
};
