import { GenericDecoder, type DecoderParameters } from "./genericDecoder";

export class LZWDecoder extends GenericDecoder {
  constructor(parameters: DecoderParameters) {
    super(parameters);
  }

  public getDecoderId(): string {
    return "lzw-decoder";
  }
}
