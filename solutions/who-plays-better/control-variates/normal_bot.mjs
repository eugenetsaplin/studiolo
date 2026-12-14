// The library level `normal` wrapped as a module bot. Used only for check (a): it goes through the lab's solver path
// (the view is cloned, the seed is replaced by its sha256 print), exactly as the module bot of card 001 does.
import { chooseAction as lib } from '../../../bots/index.js';
export const chooseAction = (args) => lib(args);
