// The executable scenarios of tests/features/voice-input.feature for the forms: every free-text box has the kit's hold-to-talk mic.
// The microphone is voice-kit's honest fake (its recogniser says 'Please read me the first chapter' word by word, then ends).
// The Sort sheet's Memo and the card owner's name are in SortSheet.test.tsx and family-section.test.tsx, with their own set-up.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ASYNC_WAIT_MS } from "pwa-kit/test-preset";
import type { ReactElement } from "react";
import { installMic } from "voice-kit/testing/mic";
import { db } from "@/db/database";
import { FormTutorContext } from "@/tutor/tutor-context";
import type { FormTalkAsk, FormTalkRequest } from "@/tutor/form-talk";
import { FixUnknownItemModal } from "./fix-unknown-item-modal";
import { ItemForm } from "./item-form";
import { ReplyBox } from "./reply-box";
import { StoreForm } from "./store-form";
import { StoreSelector } from "./store-selector";

type Box = HTMLInputElement | HTMLTextAreaElement;

let mic: ReturnType<typeof installMic> | undefined;
const speechOn = (options: Parameters<typeof installMic>[1] = {}) => {
  mic = installMic(window, { openMs: 10, ...options });
};
afterEach(() => {
  mic?.uninstall();
  mic = undefined;
});

const mics = () => screen.queryAllByRole("button", { name: /^Hold to talk/ }).map((b) => b.getAttribute("aria-label"));
const micFor = (name: string) => screen.getByRole("button", { name: `Hold to talk: ${name}` });
const box = (label: string) => screen.getByLabelText(label) as Box;

/** Holds the box's mic until the first word is in the box, then lets go and waits for the hold to end. */
async function dictate(name: string, into: Box) {
  const button = micFor(name);
  fireEvent.pointerDown(button);
  await waitFor(() => expect(into.value).toContain("Please"), { timeout: ASYNC_WAIT_MS });
  fireEvent.pointerUp(button);
  await waitFor(() => expect(button).toHaveAttribute("data-state", "idle"), { timeout: ASYNC_WAIT_MS });
}

describe("a mic on the reply box", () => {
  async function open(onSend: (words: string) => Promise<string | null>) {
    const user = userEvent.setup();
    render(<ReplyBox subject="Chewy" onSend={onSend} />);
    await user.click(screen.getByRole("button", { name: "Reply" }));
    return { user, reply: box("Your reply to Chewy") };
  }

  it("shows the words while he speaks, after what the box held, and sends only on Send", async () => {
    speechOn();
    const onSend = vi.fn(async () => null);
    const { user, reply } = await open(onSend);
    await user.type(reply, "Yes,");

    const button = micFor("Your reply");
    fireEvent.pointerDown(button);
    await waitFor(() => expect(reply.value).toBe("Yes, Please"), { timeout: ASYNC_WAIT_MS });
    // still holding: more words arrive after the first
    await waitFor(() => expect(reply.value).toContain("Yes, Please read"), { timeout: ASYNC_WAIT_MS });
    expect(button).toHaveAttribute("data-state", "listening");
    fireEvent.pointerUp(button);
    await waitFor(() => expect(button).toHaveAttribute("data-state", "idle"), { timeout: ASYNC_WAIT_MS });
    expect(onSend).not.toHaveBeenCalled();

    const said = reply.value;
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledExactlyOnceWith(said);
  });

  it("keeps to the box's own limit of 1000 characters", async () => {
    speechOn();
    const { reply } = await open(async () => null);
    fireEvent.change(reply, { target: { value: "x".repeat(997) } });
    const button = micFor("Your reply");
    fireEvent.pointerDown(button);
    await waitFor(() => expect(reply.value).toHaveLength(1000), { timeout: ASYNC_WAIT_MS });
    fireEvent.pointerUp(button);
    await waitFor(() => expect(button).toHaveAttribute("data-state", "idle"), { timeout: ASYNC_WAIT_MS });
    expect(reply.value).toHaveLength(1000);
  });

  it("says why beside the box when the microphone is not allowed, and leaves his words", async () => {
    speechOn({ denied: true });
    const { user, reply } = await open(async () => null);
    await user.type(reply, "Yes");
    const button = micFor("Your reply");
    fireEvent.pointerDown(button);
    expect(await screen.findByText(/microphone is not allowed for Trade Tracker/, {}, { timeout: ASYNC_WAIT_MS })).toBeInTheDocument();
    fireEvent.pointerUp(button);
    expect(reply.value).toBe("Yes");
  });
});

describe("a mic on the store form", () => {
  it("has one on Store Name, City and Notes, none elsewhere, and saves what was said only on Save", async () => {
    speechOn();
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<StoreForm initialValues={{ name: "Stop & Shop", notes: "Side door." }} onSubmit={onSubmit} onCancel={vi.fn()} />);
    expect(mics()).toEqual(["Hold to talk: Store Name", "Hold to talk: City", "Hold to talk: Notes"]);

    await dictate("Notes", box("Notes (optional)"));
    await dictate("City", box("City"));
    await dictate("Store Name", box("Store Name"));
    expect(box("Notes (optional)").value).toMatch(/^Side door\. Please/);
    expect(box("City").value).toMatch(/^Please/);
    expect(box("Store Name").value).toMatch(/^Stop & Shop Please/);
    expect(onSubmit).not.toHaveBeenCalled();

    const shown = { name: box("Store Name").value, city: box("City").value, notes: box("Notes (optional)").value };
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ ...shown, state: "" });
  });
});

describe("a mic on the item form", () => {
  it("has one on Name and Category, none on barcode or price, and saves only on Save", async () => {
    speechOn();
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<ItemForm initialValues={{ name: "Kale" }} onSubmit={onSubmit} onCancel={vi.fn()} />);
    expect(mics()).toEqual(["Hold to talk: Name", "Hold to talk: Category"]);

    await dictate("Name", box("Name"));
    const category = box("Category (optional)");
    await dictate("Category", category);
    expect(box("Name").value).toMatch(/^Kale Please/);
    expect(onSubmit).not.toHaveBeenCalled();

    const shown = { name: box("Name").value, category: category.value };
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(shown));
  });
});

describe("a mic on Identify Item", () => {
  it("has one on Name and Category, none on the barcode, and saves only on Save", async () => {
    speechOn();
    await Promise.all(db.tables.map((table) => table.clear()));
    const onSaved = vi.fn();
    render(<FixUnknownItemModal itemId="nothing" currentPrice={1} onSave={onSaved} onCancel={vi.fn()} />);
    expect(mics()).toEqual(["Hold to talk: Name", "Hold to talk: Category"]);
    await dictate("Name", box("Name"));
    expect(box("Name").value).toMatch(/^Please/);
    expect(onSaved).not.toHaveBeenCalled();
    expect(await db.items.count()).toBe(0);
  });
});

describe("a mic on the tutor's answer", () => {
  it("is added to what he typed and reaches the tutor only on Reply", async () => {
    speechOn();
    const user = userEvent.setup();
    const requests: FormTalkRequest[] = [];
    const ask: FormTalkAsk = async (request) => {
      requests.push(request);
      return { answer: "What is the store called?", form_ask: "name" };
    };
    render(
      <FormTutorContext value={ask}>
        <StoreForm onSubmit={vi.fn()} onCancel={vi.fn()} />
      </FormTutorContext>,
    );
    await user.click(screen.getByRole("button", { name: "Let the tutor do it" }));
    await screen.findByText("What is the store called?");
    const answer = box("Your answer");
    await user.type(answer, "It is");
    await dictate("Your answer", answer);
    expect(answer.value).toMatch(/^It is Please/);
    expect(requests).toHaveLength(1);

    const said = answer.value;
    await user.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].question).toBe(said);
  });
});

describe("a search box has no mic", () => {
  it("Search stores", () => {
    speechOn();
    render(<StoreSelector stores={[]} onSelect={vi.fn()} onCreateNew={vi.fn()} />);
    expect(screen.getByPlaceholderText("Search stores...")).toBeInTheDocument();
    expect(mics()).toEqual([]);
  });
});

describe("a phone with no speech support", () => {
  // jsdom has no recogniser, and no fake is installed
  const forms: [string, ReactElement][] = [
    ["the store form", <StoreForm onSubmit={vi.fn()} onCancel={vi.fn()} />],
    ["the item form", <ItemForm onSubmit={vi.fn()} onCancel={vi.fn()} />],
    ["Identify Item", <FixUnknownItemModal itemId="nothing" currentPrice={1} onSave={vi.fn()} onCancel={vi.fn()} />],
  ];

  it.each(forms)("shows no mic on %s", (_name, form) => {
    render(form);
    expect(mics()).toEqual([]);
  });

  it("types and saves as before", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<StoreForm onSubmit={onSubmit} onCancel={vi.fn()} />);
    await user.type(box("Store Name"), "Costco");
    await user.type(box("Notes (optional)"), "Bulk");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ name: "Costco", city: "", state: "", notes: "Bulk" });
  });

  it("replies as before", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => null);
    render(<ReplyBox subject="Chewy" onSend={onSend} />);
    await user.click(screen.getByRole("button", { name: "Reply" }));
    expect(mics()).toEqual([]);
    await user.type(box("Your reply to Chewy"), "Pets");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledExactlyOnceWith("Pets");
  });
});
