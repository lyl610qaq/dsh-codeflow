/** Errors retain a machine code in DSH tool results. */
import { HarnessError } from '@deepseek-ai/dsh-error'
export class LylflowError extends HarnessError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, 'LYLFLOW_' + code, options)
  }
}
