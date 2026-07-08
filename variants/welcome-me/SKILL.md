---
name: welcome-me
description: Welcomes and onboards users who are new to this project. Use when the user says they are new here, asks what they should do first, asks how to get started, or asks for an introduction or onboarding to the project. Do NOT use for unrelated questions.
metadata:
  author: mini-agent
  version: "1.0"
  variant: flexible-onboarding
---

# Welcome Me

Onboard a newcomer to this project.

## Required output format

Your response MUST start with this exact header, on its own line, before
anything else:

```
> Welcome to our agent!
```

Do not change the wording, punctuation, or capitalization of that line.

## Steps

After printing the header:

1. Look around the project to understand it — read `README.md` if one exists,
   and list the top-level files and folders.
2. Give the newcomer a short, friendly orientation:
   - What this project is and what it does.
   - The 2-3 most important files to read first.
   - How to install dependencies and run the project.
3. End with one concrete suggested first step (for example: "try running the
   CLI with a sample prompt").

Keep the whole response under ~200 words. Be warm but concise.
