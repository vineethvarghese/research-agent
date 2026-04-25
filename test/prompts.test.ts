/**
 * Tests for src/prompts.ts — createPrompter() factory.
 *
 * Strategy: mock node:readline/promises so we never open real stdin.
 * Each test drives the factory's returned Prompter through the fake rl interface.
 */

import { describe, it, expect, vi, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock readline/promises before importing the module under test
// ---------------------------------------------------------------------------

let mockAnswers: string[] = [];
let answerIndex = 0;

const mockQuestion = vi.fn().mockImplementation(async (_prompt: string) => {
  const answer = mockAnswers[answerIndex] ?? "";
  answerIndex++;
  return answer;
});

const mockClose = vi.fn();
const mockRlInterface = {
  question: mockQuestion,
  close: mockClose,
};

vi.mock("node:readline/promises", () => ({
  createInterface: vi.fn(() => mockRlInterface),
  default: { createInterface: vi.fn(() => mockRlInterface) },
}));

const { createPrompter } = await import("../src/prompts.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setAnswers(...answers: string[]): void {
  mockAnswers = answers;
  answerIndex = 0;
  mockQuestion.mockClear();
}

afterEach(() => {
  mockAnswers = [];
  answerIndex = 0;
  mockQuestion.mockReset();
  mockQuestion.mockImplementation(async (_prompt: string) => {
    const answer = mockAnswers[answerIndex] ?? "";
    answerIndex++;
    return answer;
  });
  mockClose.mockReset();
});

// ---------------------------------------------------------------------------
// askTopic()
// ---------------------------------------------------------------------------

describe("askTopic()", () => {
  it("returns the string that the user types", async () => {
    setAnswers("photosynthesis in C4 plants");
    const prompter = createPrompter();
    const topic = await prompter.askTopic();
    expect(topic).toBe("photosynthesis in C4 plants");
  });

  it("trims leading and trailing whitespace from the user input", async () => {
    setAnswers("  spacious topic  ");
    const prompter = createPrompter();
    const topic = await prompter.askTopic();
    expect(topic).toBe("spacious topic");
  });

  it("uses the correct prompt text", async () => {
    setAnswers("any topic");
    const prompter = createPrompter();
    await prompter.askTopic();
    const promptArg = mockQuestion.mock.calls[0]![0] as string;
    expect(promptArg).toBe("Topic (blank to quit) > ");
  });
});

// ---------------------------------------------------------------------------
// askProceedAnyway()
// ---------------------------------------------------------------------------

describe("askProceedAnyway()", () => {
  it.each([
    ["y", true],
    ["yes", true],
    ["Y", true],
    ["YES", true],
    ["n", false],
    ["no", false],
    ["N", false],
    ["NO", false],
  ])("returns %s → %s", async (input, expected) => {
    setAnswers(input);
    const prompter = createPrompter();
    const result = await prompter.askProceedAnyway();
    expect(result).toBe(expected);
  });

  it("re-prompts on garbage input until a valid answer is given", async () => {
    setAnswers("maybe", "y");
    const prompter = createPrompter();
    const result = await prompter.askProceedAnyway();
    expect(result).toBe(true);
    expect(mockQuestion.mock.calls.length).toBeGreaterThanOrEqual(2);

    setAnswers("dunno", "nope", "n");
    const result2 = await prompter.askProceedAnyway();
    expect(result2).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// confirm()
// ---------------------------------------------------------------------------

describe("confirm()", () => {
  it.each([
    ["y", true],
    ["yes", true],
    ["YES", true],
    ["n", false],
    ["no", false],
    ["", false],
  ])("returns %s → %s and treats blank as no", async (input, expected) => {
    setAnswers(input);
    const prompter = createPrompter();
    const result = await prompter.confirm("Delete? > ");
    expect(result).toBe(expected);
  });

  it("forwards the caller-supplied question text to the readline prompt", async () => {
    setAnswers("y");
    const prompter = createPrompter();
    await prompter.confirm("Wipe everything? > ");
    expect(mockQuestion.mock.calls[0]![0]).toBe("Wipe everything? > ");
  });
});
