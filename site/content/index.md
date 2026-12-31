---
markset: true
---

::::columns{ratio="1:1" .hero}
{.eyebrow}
For teams shipping with coding agents

# Every promise your product makes, beside the code that keeps it

{.lead}
Agents write code faster than anyone can review it. Intentset writes down what your product is supposed to do, in short files beside the code. When the code changes and those files do not, CI stops the change and asks what it means.

[[See how it works](how-it-works/)]{.button .primary} [[Get started](start/)]{.button}

::col

{.small}
The promise, in `RULE-RESET-LINK-EXPIRY.md`:

```markdown
# Reset links expire after one hour

## Constraint

A password reset link stops working one hour after it is sent.
```

{.small .keeps}
The code that keeps it, in `link-expiry.ts`:

```ts
export const LINK_LIFETIME_MS = 60 * 60 * 1000;
```
::::

***

{.eyebrow}
The problem

{#problem}
## A change can pass every check and still change the product

:::grid{cols=3 .checks}
- **Tests.** The code does what the tests say.
- **Tracker.** The ticket is closed.
- **Product.** Did anyone mean to change it?
:::

:::card[An example]{.example}
Your shop's password reset links work for one hour. Customers write in that their link has already expired by the time they click it, and an agent is asked to fix it. It finds the one-hour limit, raises it to 24 hours so that links don't run out before people get to them, and updates the test that expected one hour. The complaints stop, the tests pass and CI is green. The pull request says it fixes expired reset links, which is true, and it is approved.

Nobody decided that a reset link should last a day. How long a link into someone's account stays open is a security decision, and it was made as a bug fix. The only trace of it is one number in the diff.
:::

Nobody made a mistake here. Every change makes small decisions about what the product does. When people wrote the code, those decisions passed through someone who knew the product. Now an agent makes them, and writes the tests that check them, in the same change. Neither the tests nor the tracker can tell you what the product is supposed to do, or whether anyone meant to change it.

***

{.eyebrow}
How it works

## Write the promise down, and let CI hold the code to it

:::grid{cols=3 .flow}
- **A promise.** One short file.
- **Its code.** `link-expiry.ts`
- **A change.** Code changed, record did not. CI fails.
:::

:::steps
1. **Write down what the product promises.** Each promise is a short Markdown file under `product/`, reviewed in the same pull request as the code. Your agent drafts it and a person approves it. The shop's rule above is one, without its header.
2. **Say which code keeps it.** The records name the code that delivers each promise, so Intentset knows which promises a change to that code can affect.
3. **Check every pull request.** When code changes and the records that describe it do not, CI fails and says why:

   ```text
   ### SLICE-ACCOUNT-RESET: Password reset

   - Not acknowledged: update the records below, or say in a commit that no behavior changed.
   - Code changed: src/features/accounts/reset/policies/link-expiry.test.ts
   - Code changed: src/features/accounts/reset/policies/link-expiry.ts
   - Records describing it, none changed: ADR-RESET-LINK-LIFETIME, BEH-RESET-PASSWORD, RULE-RESET-LINK-EXPIRY, RULE-RESET-LINK-ONCE, SCN-RESET-EXPIRED, SLICE-ACCOUNT-RESET, TEST-RESET-LINK-EXPIRY
   ```

   {.small .muted}
   Real output of `intentset review --fail-on-drift`, trimmed to the part that failed.
:::

Now the change has to say what it means. If reset links really should last a day, the agent updates the rule, and the reviewer reads one line before any code:

```diff
-A password reset link stops working one hour after it is sent.
+A password reset link stops working 24 hours after it is sent.
```

If nothing the product does changed, as in a refactor, a line in the commit message says so. Either way, a person sees the decision in plain words before it merges.

***

{.eyebrow}
What it is

## Plain files you own, and a command that checks them

- **Files you own.** The records are Markdown in your repository. Anyone can read them, on GitHub or in an editor, with nothing installed.
- **A command-line tool.** `@intentset/cli` on npm runs on your machine and in CI. There is no service, no database and no account.
- **Open.** The format is an open specification and the tool is MIT-licensed, so any tool can read the records.
- **Next to what you have.** Your tests, your pull requests and your agents' instructions stay as they are. Intentset ties them to what the product promises.

***

:::card{.closing}
## Start with one feature you already have

{.lead}
An agent writes down one feature from your code and tests. You review what it wrote and see what it finds.

[[Get started](start/)]{.button .primary} [[See how it works](how-it-works/)]{.button}
:::
