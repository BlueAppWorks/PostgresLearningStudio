import { redirect } from "next/navigation";

// The editor used to be called "Workspace".
export default function OldWorkspace() {
  redirect("/editor");
}
