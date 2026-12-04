# ONE CLICK SaaS

Central SaaS administration platform for ONE CLICK products.

## Project status

Initial scaffold only. No authentication, billing, tenant management, or database integration has been implemented yet.

## Planned modules

- Super admin authentication and authorization
- Company and tenant management
- Product and feature entitlements
- Subscription plans and usage limits
- Billing records and audit logs
- Secure integration with ONE CLICK HR

## Initial Vercel setup

Import this repository using the Other framework preset. The initial static landing page is `index.html` at the repository root. No build command or environment variables are required for this placeholder.

## Security

Keep all database passwords, server-side keys, tokens, and customer data out of Git. Use a separate SaaS Supabase project and server-side environment variables when integration is implemented. Enable row-level security and verify tenant isolation before using real data.

Do not connect existing RCL production services. No scheduled jobs or automatic database migrations are included.
