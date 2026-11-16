<script lang="ts">
  import { BASE_PATH } from "#lib/base.ts";
  import H2 from "#lib/components/doc-h2.svelte";
  import P from "#lib/components/doc-p.svelte";
  import DocPage, { link } from "#lib/components/doc-page.svelte";
  import { CONTACT_EMAIL, ISSUES_URL, REPO_URL } from "#lib/contact.ts";
</script>

<DocPage
  title="Support"
  documentTitle="Support — kip"
  description="How to reach the people who make kip."
  route="/support/"
>
  <H2>Email</H2>
  <P
    >Write to
    <a class={link} href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
    for anything — and especially for anything private, like a privacy request
    or a safety concern. It goes straight to us, not onto a public page.</P
  >
  <H2>Bugs and questions</H2>
  <P
    ><a class={link} href={ISSUES_URL}>Open an issue on GitHub</a>
    — public, and the fastest way to get something fixed.</P
  >
  <H2>Source</H2>
  <P
    >kip is open source under the MIT license:
    <a class={link} href={REPO_URL}>github.com/hafacc/kip</a>.</P
  >
  <P
    >More on how to use kip, and how to stop its texts, is on the
    <a class={link} href="{BASE_PATH}/help/">Help page</a>.</P
  >
</DocPage>
