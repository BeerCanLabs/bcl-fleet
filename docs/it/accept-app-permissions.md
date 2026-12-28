# Let Rev and Cody write on GitHub issues

From fleet release 0.20.0 on, Rev and Cody need **Issues: Read and write**: Rev for the report of a review round on an epic,
Cody for the note on a story that has to be thought through again. Nothing else changes: Rev still cannot push code.

GitHub Apps created with this release have it. **An app that exists already needs these steps, once for Rev's app and once
for Cody's.** The installer and the factory cannot do them.

1. **Change the app.** The person who manages it opens it on GitHub: the owner's **Settings, Developer settings, GitHub Apps**,
   then **Edit** next to the app. The owner is the organization or person the app was created under.
2. Open **Permissions & events**. Under **Repository permissions**, set **Issues** to **Read and write**, and save.
3. **Accept it.** An owner of each organization that has the app opens the organization's **Settings, GitHub Apps** and accepts the request
   shown at the app. GitHub also sends the owners an email about it.
4. **Check it.** Run `factory fleet status`, or open fleet setup in the portal. Neither names `issues:write` for Rev or Cody
   any more.

**Until step 3 is done** the apps keep the permissions they have, and nothing that works today stops.

- `install` and `upgrade` name `issues:write` as an open step and keep their exit code; `factory fleet status` exits 3.
- The setup page's GitHub Apps item, and the check of a new product's repo, are not Ready.
