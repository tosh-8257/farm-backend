-- Mkulima Connect Apps: expanded built-in integrations catalog (MKU-34)
-- Idempotent: existing rows (including the original 9) are left untouched.
INSERT INTO "mk_integrations" ("slug", "name", "category", "auth_type", "description", "icon", "scopes_json", "sensitive_actions_json", "is_enabled")
VALUES
  -- Communication
  ('outlook', 'Microsoft Outlook', 'communication', 'oauth2', 'Read, search, and draft Outlook mail, and send emails with confirmation.', 'alternate_email', '["offline_access","User.Read","Mail.Read","Mail.Send"]'::jsonb, '["send_message","delete_data"]'::jsonb, true),
  ('microsoft-teams', 'Microsoft Teams', 'communication', 'oauth2', 'Read Teams channels and chats, and post messages with confirmation.', 'groups', '["offline_access","User.Read","Team.ReadBasic.All","Channel.ReadBasic.All","ChannelMessage.Send"]'::jsonb, '["send_message","delete_data"]'::jsonb, true),
  ('whatsapp-business', 'WhatsApp Business', 'communication', 'oauth2', 'Manage WhatsApp Business message templates and send customer messages with confirmation.', 'chat', '["whatsapp_business_management","whatsapp_business_messaging","business_management"]'::jsonb, '["send_message"]'::jsonb, true),
  ('telegram', 'Telegram Bot', 'communication', 'api_key', 'Connect a Telegram bot with its bot token to read updates and send messages with confirmation.', 'send', '["read","write"]'::jsonb, '["send_message"]'::jsonb, true),
  ('discord', 'Discord', 'communication', 'oauth2', 'List servers and channels, read context, and post messages with confirmation.', 'headset_mic', '["identify","guilds","bot"]'::jsonb, '["send_message","delete_data"]'::jsonb, true),
  ('zoom', 'Zoom', 'communication', 'oauth2', 'View upcoming meetings, schedule or cancel meetings, and read meeting details.', 'videocam', '["meeting:read","meeting:write","user:read"]'::jsonb, '["delete_data","send_message"]'::jsonb, true),
  ('twilio', 'Twilio SMS & Voice', 'communication', 'api_key', 'Send SMS and manage calls through Twilio using your Account SID and Auth Token.', 'sms', '["read","write"]'::jsonb, '["send_message","purchase"]'::jsonb, true),
  ('sendgrid', 'SendGrid', 'communication', 'api_key', 'Send transactional email and review delivery stats through SendGrid with confirmation.', 'forward_to_inbox', '["mail.send","stats.read"]'::jsonb, '["send_message"]'::jsonb, true),
  ('mailchimp', 'Mailchimp', 'communication', 'oauth2', 'Manage audiences, review campaign reports, and send campaigns with confirmation.', 'campaign', '["read","write"]'::jsonb, '["send_message","delete_data"]'::jsonb, true),
  -- Social & Marketing
  ('x-twitter', 'X / Twitter', 'social', 'oauth2', 'Read posts and mentions, draft posts, and publish to X with confirmation.', 'tag', '["tweet.read","users.read","tweet.write","offline.access"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('linkedin', 'LinkedIn', 'social', 'oauth2', 'Read your LinkedIn profile and publish posts with confirmation.', 'work', '["openid","profile","email","w_member_social"]'::jsonb, '["publish_deploy"]'::jsonb, true),
  ('instagram', 'Instagram', 'social', 'oauth2', 'Read Instagram Business insights and media, and publish posts with confirmation.', 'photo_camera', '["instagram_basic","instagram_content_publish","pages_show_list"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('facebook', 'Facebook Pages', 'social', 'oauth2', 'Read Facebook Page insights and posts, and publish Page posts with confirmation.', 'facebook', '["pages_show_list","pages_read_engagement","pages_manage_posts"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('tiktok', 'TikTok', 'social', 'oauth2', 'Read your TikTok profile and videos, and publish content with confirmation.', 'music_note', '["user.info.basic","video.list","video.publish"]'::jsonb, '["publish_deploy"]'::jsonb, true),
  ('youtube', 'YouTube', 'social', 'oauth2', 'View channel videos, comments, and analytics, and update video details with confirmation.', 'smart_display', '["https://www.googleapis.com/auth/youtube.readonly","https://www.googleapis.com/auth/yt-analytics.readonly"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  -- Productivity & Collaboration
  ('google-sheets', 'Google Sheets', 'productivity', 'oauth2', 'Read, search, and update spreadsheet data in Google Sheets.', 'table_chart', '["https://www.googleapis.com/auth/spreadsheets.readonly","https://www.googleapis.com/auth/spreadsheets"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('google-docs', 'Google Docs', 'productivity', 'oauth2', 'Read, summarize, and draft documents in Google Docs.', 'article', '["https://www.googleapis.com/auth/documents.readonly","https://www.googleapis.com/auth/documents"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('airtable', 'Airtable', 'productivity', 'oauth2', 'Browse bases and tables, and create or update records with confirmation.', 'grid_view', '["data.records:read","data.records:write","schema.bases:read"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('trello', 'Trello', 'productivity', 'api_key', 'Browse boards, lists, and cards, and create or move cards with confirmation.', 'view_kanban', '["read","write"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('asana', 'Asana', 'productivity', 'oauth2', 'View projects and tasks, and create or update tasks with confirmation.', 'task_alt', '["default"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('monday', 'Monday.com', 'productivity', 'oauth2', 'Read boards and items, and create or update items with confirmation.', 'dashboard', '["boards:read","boards:write","updates:read"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('linear', 'Linear', 'productivity', 'oauth2', 'Browse teams, issues, and projects, and create or update issues with confirmation.', 'linear_scale', '["read","write"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('jira', 'Jira', 'productivity', 'oauth2', 'Search Jira issues, view sprints, and create or update issues with confirmation.', 'bug_report', '["read:jira-work","write:jira-work","offline_access"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('confluence', 'Confluence', 'productivity', 'oauth2', 'Search and read Confluence pages, and create or update pages with confirmation.', 'menu_book', '["read:confluence-content.all","write:confluence-content","offline_access"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('calendly', 'Calendly', 'productivity', 'oauth2', 'View scheduled events and availability, and manage bookings with confirmation.', 'event_available', '["default"]'::jsonb, '["delete_data","send_message"]'::jsonb, true),
  -- Storage & Files
  ('onedrive', 'Microsoft OneDrive', 'storage', 'oauth2', 'Read, search, and manage files and folders in OneDrive.', 'cloud', '["offline_access","User.Read","Files.Read","Files.ReadWrite"]'::jsonb, '["delete_data","share_external"]'::jsonb, true),
  ('dropbox', 'Dropbox', 'storage', 'oauth2', 'Browse, search, and manage files and folders in Dropbox.', 'cloud_download', '["files.metadata.read","files.content.read","files.content.write"]'::jsonb, '["delete_data","share_external"]'::jsonb, true),
  ('box', 'Box', 'storage', 'oauth2', 'Browse, search, and manage files and folders in Box.', 'inventory_2', '["root_readwrite"]'::jsonb, '["delete_data","share_external"]'::jsonb, true),
  -- Commerce & Payments
  ('woocommerce', 'WooCommerce', 'commerce', 'api_key', 'Inspect store products, orders, and inventory on your WooCommerce store using REST API keys.', 'shopping_cart', '["read","write"]'::jsonb, '["purchase","delete_data","publish_deploy"]'::jsonb, true),
  ('stripe', 'Stripe', 'commerce', 'oauth2', 'View payments, customers, and balances, and create payment links or refunds with confirmation.', 'payment', '["read_write"]'::jsonb, '["purchase","delete_data"]'::jsonb, true),
  ('paystack', 'Paystack', 'commerce', 'api_key', 'View Paystack transactions, customers, and settlements, and manage transfers with confirmation.', 'payments', '["read","write"]'::jsonb, '["purchase","delete_data"]'::jsonb, true),
  ('quickbooks', 'QuickBooks', 'commerce', 'oauth2', 'Read invoices, expenses, and reports, and create invoices with confirmation.', 'receipt_long', '["com.intuit.quickbooks.accounting"]'::jsonb, '["purchase","delete_data","send_message"]'::jsonb, true),
  ('xero', 'Xero', 'commerce', 'oauth2', 'Read invoices, contacts, and financial reports, and create invoices with confirmation.', 'account_balance', '["offline_access","accounting.transactions","accounting.contacts","accounting.reports.read"]'::jsonb, '["purchase","delete_data","send_message"]'::jsonb, true),
  -- CRM & Sales
  ('hubspot', 'HubSpot', 'crm', 'oauth2', 'Search contacts, companies, and deals, and update CRM records with confirmation.', 'contacts', '["crm.objects.contacts.read","crm.objects.contacts.write","crm.objects.deals.read"]'::jsonb, '["delete_data","send_message"]'::jsonb, true),
  ('salesforce', 'Salesforce', 'crm', 'oauth2', 'Query accounts, leads, and opportunities, and update records with confirmation.', 'business_center', '["api","refresh_token"]'::jsonb, '["delete_data","send_message"]'::jsonb, true),
  -- Design & Creative
  ('figma', 'Figma', 'design', 'oauth2', 'Read Figma files, comments, and components, and post comments with confirmation.', 'design_services', '["file_content:read","file_comments:read","file_comments:write"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('canva', 'Canva', 'design', 'oauth2', 'Browse Canva designs and folders, and create designs with confirmation.', 'palette', '["design:meta:read","design:content:read","design:content:write","folder:read"]'::jsonb, '["delete_data","publish_deploy"]'::jsonb, true),
  -- Developer & Cloud
  ('gitlab', 'GitLab', 'developer', 'oauth2', 'Browse GitLab projects, issues, and merge requests, or push changes with confirmation.', 'terminal', '["read_api","api"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('render', 'Render', 'developer', 'api_key', 'View Render services, deploys, and logs, and trigger deploys with confirmation.', 'dns', '["read","write"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('cloudflare', 'Cloudflare', 'developer', 'api_key', 'Inspect zones, DNS records, and Workers, and change settings with confirmation.', 'security', '["read","write"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('firebase', 'Firebase', 'developer', 'api_key', 'Inspect Firebase projects and configuration using a Google service account or access token.', 'local_fire_department', '["read","write"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('vercel', 'Vercel', 'developer', 'api_key', 'View Vercel projects, deployments, and logs, and trigger deployments with confirmation.', 'change_history', '["read","write"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('supabase', 'Supabase', 'developer', 'api_key', 'Inspect Supabase projects and query data using a personal access token or project key.', 'storage', '["read","write"]'::jsonb, '["delete_data","publish_deploy"]'::jsonb, true),
  ('zapier-webhooks', 'Zapier / Make Webhooks', 'developer', 'api_key', 'Trigger your Zapier or Make automation workflows by posting to their HTTPS webhook URL.', 'webhook', '["write"]'::jsonb, '["send_message","publish_deploy"]'::jsonb, true)
ON CONFLICT ("slug") DO NOTHING;
