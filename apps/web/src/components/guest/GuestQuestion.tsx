import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { GUEST_MESSAGE_MAX_LENGTH, type GuestPromptResponse } from "@t3tools/contracts/guestShare";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { derivePendingUserInputProgress } from "~/pendingUserInput";

import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { formatPendingPrimaryActionLabel } from "../chat/ComposerPrimaryActions";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

/**
 * The agent's open question, with the owner's options and its own answer box: the message box
 * below keeps whatever the guest was writing. Key it by request, so each question starts empty.
 */
export function GuestQuestion({
  question,
  responding,
  onRespond,
}: {
  readonly question: ThreadPendingUserInput;
  readonly responding: boolean;
  readonly onRespond: (response: GuestPromptResponse) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [questionIndex, setQuestionIndex] = useState(0);
  const answers = seedUserInputDraftAnswers(question.questions, drafts);
  const progress = derivePendingUserInputProgress(question.questions, answers, questionIndex);
  const { activeQuestion } = progress;
  const updateDraft = (
    questionId: string,
    update: (
      asked: ThreadPendingUserInput["questions"][number],
      draft: PendingUserInputDraftAnswer | undefined,
    ) => PendingUserInputDraftAnswer,
  ) => {
    const asked = question.questions.find((candidate) => candidate.id === questionId);
    if (asked === undefined) return false;
    setDrafts((current) => ({
      ...current,
      [questionId]: update(
        asked,
        seedUserInputDraftAnswers(question.questions, current)[questionId],
      ),
    }));
    return true;
  };
  const advance = () => {
    if (responding || !progress.canAdvance) return;
    if (!progress.isLastQuestion) {
      setQuestionIndex(progress.questionIndex + 1);
      return;
    }
    const complete = buildPendingUserInputAnswers(question.questions, answers);
    if (complete !== null) onRespond({ type: "answer", answers: complete });
  };
  if (activeQuestion === null) return null;
  return (
    <ComposerBanner.Root detached variant="info">
      <ComposerPendingUserInputPanel
        pendingUserInputs={[question]}
        cwd={undefined}
        respondingRequestIds={responding ? [question.requestId] : []}
        answers={answers}
        questionIndex={progress.questionIndex}
        onToggleOption={(questionId, optionValue) =>
          updateDraft(questionId, (asked, draft) =>
            togglePendingUserInputOptionSelection(asked, draft, optionValue),
          )
        }
        onAdvance={advance}
        onDismiss={() => onRespond({ type: "dismiss" })}
      />
      <form
        className="flex flex-wrap items-end justify-end gap-2 px-3 pt-1 pb-2"
        onSubmit={(event) => {
          event.preventDefault();
          advance();
        }}
      >
        {activeQuestion.allowCustomAnswer === false ? null : (
          <Textarea
            key={activeQuestion.id}
            size="sm"
            rows={1}
            className="min-w-0 flex-1 basis-60"
            aria-label={gt`Type your answer`}
            placeholder={
              activeQuestion.options.length === 0
                ? gt`Type your answer`
                : gt`Type your own answer, or leave this blank to use the selected option`
            }
            disabled={responding}
            maxLength={GUEST_MESSAGE_MAX_LENGTH}
            value={progress.customAnswer}
            onChange={(event) => {
              const text = event.target.value;
              updateDraft(activeQuestion.id, (asked, draft) =>
                setPendingUserInputCustomAnswer(asked, draft, text),
              );
            }}
            onKeyDown={(event) => {
              // As in the message box: Enter answers, Shift+Enter adds a line.
              if (
                event.key !== "Enter" ||
                event.shiftKey ||
                event.altKey ||
                event.nativeEvent.isComposing
              ) {
                return;
              }
              event.preventDefault();
              if (!event.repeat) advance();
            }}
          />
        )}
        {progress.questionIndex > 0 ? (
          <Button
            size="sm"
            variant="outline"
            disabled={responding}
            onClick={() => setQuestionIndex(progress.questionIndex - 1)}
          >
            {gt({ context: "button that goes to the previous question" })`Previous`}
          </Button>
        ) : null}
        <Button type="submit" size="sm" disabled={responding || !progress.canAdvance}>
          {formatPendingPrimaryActionLabel(
            {
              compact: false,
              isLastQuestion: progress.isLastQuestion,
              isResponding: responding,
              questionIndex: progress.questionIndex,
            },
            m,
          )}
        </Button>
      </form>
    </ComposerBanner.Root>
  );
}
