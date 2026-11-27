---
id: edge-case-04 # leading comment
empty_key:
quoted_colon: "a: b # not a comment"
list_inline: [one, "two"]
---

Body starts here.

---

Horizontal rule above is not frontmatter.

%%
Multiline Obsidian comment
with --- inside
%%

```markdown
---
not_frontmatter: true
---
```
