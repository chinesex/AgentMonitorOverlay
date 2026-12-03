import type { InputProps } from "../ui/input";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { useId, type ReactNode } from "react";

import { Alert, AlertDescription } from "../ui/alert";

export function WorkbenchInput({ label, ...props }: InputProps & { label: string }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} size="sm" {...props} />
    </div>
  );
}

export function WorkbenchError({ children }: { children: ReactNode }) {
  return children ? (
    <Alert variant="error" role="alert">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  ) : null;
}

export function fieldText(fields: FormData, key: string): string {
  const value = fields.get(key);
  return typeof value === "string" ? value.trim() : "";
}
