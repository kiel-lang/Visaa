import { redirect } from "next/navigation";

export default function ConsoleIndex(): never {
  redirect("/console/chat");
}
