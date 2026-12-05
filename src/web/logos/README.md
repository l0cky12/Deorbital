# App logos

The Marketplace's app logos, one SVG per app, named by the app's id in `src/web/marketplace.html`. Each logo is a trademark of its owner and is shown only to name that owner's app.

Where they came from:

- [gilbarbara/logos](https://github.com/gilbarbara/logos) (CC0): Google Drive, Notion, Slack, Figma, Cloudflare, Supabase, Vercel, Datadog, Google Analytics, PostHog.
- [svgl](https://github.com/pheralb/svgl): Google Calendar, Google Sheets, Gmail, Microsoft Outlook, Canva.
- [Simple Icons](https://github.com/simple-icons/simple-icons) 13.21.0 (CC0), filled with the brand colour: Google Docs, HubSpot, Mailchimp.

Before a file is added it is checked: no script, no event handler, no external reference, no embedded image. The XML prolog, comments, titles and the fixed width and height are dropped so the tile sizes it. `test/marketplace.test.ts` checks every file again.
