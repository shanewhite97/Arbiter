# How Arbiter matches a question to past rulings

When an agent asks a question, Arbiter looks for rulings that already answer it. It answers on its own only when the evidence clears the bar for the question's stakes (0.5 low, 0.8 medium, 0.95 high; critical always goes to a person).

## The steps

1. **Shortlist by wording.** The question is embedded and compared with every eligible ruling: people's rulings, approved rules and answers kept in a spot check, in the question's area or the default area. A ruling's score is how close its own question is, or a wording a person confirmed by answering it. Model-written paraphrases only widen the shortlist for step 4: taking the best of many paraphrases makes near-misses look closer than they are (in a benchmark of 201 asks, precision at 0.85 fell from 97% to 93% when paraphrases counted). This is fast and free.
2. **Rules and rulings.** An approved rule at 0.85 similarity or more answers the question (confidence 0.97). So does one ruling at `retrieval.ruling_match` (0.85) or more (confidence 0.9). In both cases, no close ruling may have answered differently. If one has, or the ruling's answer is not one of the options, nothing votes: the model check, or a person, decides. Without this, look-alike rulings could outvote the one ruling that asks the same thing (in a scale test at 2,000 rulings, votes alone gave 9 wrong answers and no right ones).
3. **Several rulings agreeing.** Only when no ruling asks the same thing, rulings at 0.7 (`near`) or more vote, weighted by how close they are. Agreement raises confidence; any disagreement lowers it sharply.
4. **The model check.** If that doesn't clear the bar, and the review model is on, the rulings at 0.4 (`shortlist`) or more go to the model, which says which one, if any, settles the question. Arbiter checks the claim: it must be a ruling it sent, its answer must be one of the question's options, and no close ruling may disagree. The answer is then that ruling's own answer, with confidence 0.9, citing the ruling. The model never writes an answer.

The model check runs on `retrieval.match_models`, cheapest first: Claude Sonnet 5.5, then Claude Opus 5.5 only when Sonnet finds no ruling. On the 201-question benchmark (in the project's matching research), that answered 95% of answerable questions with none wrong, at about $4.40 per 1,000 asks. Opus alone answered 92% at $5.50, Sonnet alone 90% at $2.70, and Haiku alone 90% but with 3 wrong. An empty list uses `review.model`'s model alone.

Nothing is matched to a question someone recorded as deliberately open. At high stakes, one model's match (0.9) is not enough, so by default the model isn't asked. With `retrieval.agreement_match: true`, every model in `match_models` is asked, and if all name the same ruling it counts as 0.97, enough for high stakes. On the benchmark, Sonnet and Opus agreeing answered 86% with none wrong. Critical stakes always go to a person.

## Asking again while waiting

When the same agent asks the same question (same wording apart from case and punctuation, same options, same area) while an escalation for it still waits on a person, the ask joins that escalation instead of opening another. The person answers once, every waiting ask gets the answer, and the ask rate counts the question once.

Every answer Arbiter gives on its own can be spot-checked (`arbiter spot-check` or the console). Overturns count against the overturn-rate kill criterion, so a matcher that's too eager shows up in `arbiter stats`.

## Other wordings of a ruling

Embeddings compare wording, not meaning: "Which difficulty does a brand new save start on?" scores only 0.52 against "Which difficulty level is the default?". So each ruling also keeps other wordings of its question, in `ruling_phrasings`:

- **Paraphrases.** In the background, the server has the review model write five other ways to ask each eligible ruling's question (one model call per ruling, once). `arbiter rulings paraphrase` does the same on demand, for example to fill in existing rulings.
- **Learned wordings.** When a person answers a question with the same answer as a ruling Arbiter had shortlisted, the question is stored as a wording of that ruling, and the new ruling is linked to it (`restates`).

Learned wordings count at step 2, so a question asked again in the same words is answered with no model call. Paraphrases put the right ruling in front of the model check for almost every reworded question.

## Settings

```yaml
retrieval:
  near: 0.7
  rule_match: 0.85
  ruling_match: 0.85
  shortlist: 0.4
  model_match: true   # needs review.model enabled
  match_models: [claude-sonnet-5-5, claude-opus-5-5]   # cheapest first; [] = review.model alone
  agreement_match: false   # true lets high stakes be answered when all match_models agree
```
