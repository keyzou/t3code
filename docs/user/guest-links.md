# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live, and you choose whether the messages they send wait for your approval or run right away.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Pick an [access level](#access-levels), then create the link.
3. Send the copied link to one person (works in one browser and expires after 24 hours).

Choose **Stop sharing** in the thread anytime to revoke immediately. To see every shared thread, open **Settings → Sharing & access** and pick the machine (on mobile, one list covers every machine the filter shows). **Shared threads** lists each link that has not expired, used or not, and when it ends, with its own **Stop sharing** (on mobile, tap the thread). Archiving the thread, generating a new link, or unlinking T3 Connect also ends the link.

## Access levels

- **Approve each message** (the default): guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run one as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.
- **Full access**: guest messages run right away under the guest's name, or queue behind the current turn, without asking you. The guest also answers or dismisses the agent's questions, approves or declines what it asks to do, and stops the current turn. Stopping also stops the tasks the thread delegated and holds queued messages, as your own Stop does. The guest can have the agent run commands on your machine in the thread's permission mode, so only give it to someone you would let use that machine.

Change the level of a live link from the thread's header on web and desktop, or above the composer on mobile; the link stays the same and the guest's page updates. The new level applies to what the guest does after the change: messages already waiting still wait for you, and work already running continues.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, or reverting. Answering questions or approvals and stopping a turn need full access.
- **Always yours**: Guests can allow something for the session at most, never with a longer-lasting **Always allow**, and cards that ask for a secret, a link, feedback, or a hand-off wait for you at any level. What a guest allows with **Always allow this session** stays in effect for the agent's session, even after you stop sharing.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across messages waiting for approval. Dismissing or ending the link deletes pending files.
