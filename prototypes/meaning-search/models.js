// One entry per model. To try another, add an entry and change MODEL.
//   pooling: "mean" (average of the word outputs), "cls" (the first one) or
//            "sentence" (the file already gives one result per text).
//   prefix:  text some models want in front of a question or a passage.

export const MODELS = {
  bekko: {
    name: "bekko-embedding-v1-a8m",
    licence: "MIT",
    page: "https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m",
    base: "https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m/resolve/c721113d59a1d91b447450324f51c4b3332c924a/",
    files: {
      model: {
        label: "The model file",
        path: "onnx/model.onnx",
        localPath: "bekko/model.onnx",
        size: 130099079,
        sha256: "96d8cc6199e96357b21b2fb12f6d7ffd2d4abc7b182fe94b5468fbd6dc819af7",
      },
      tokenizer: {
        label: "The word list",
        path: "tokenizer.json",
        localPath: "bekko/tokenizer.json",
        size: 34363442,
        sha256: "8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392",
      },
    },
    output: "last_hidden_state",
    pooling: "mean",
    prefix: { question: "", passage: "" },
    maxLength: 512,
  },
};

export const MODEL = MODELS.bekko;
export const CACHE_NAME = "meaning-search-model";
export const downloadBytes = (model) => Object.values(model.files).reduce((sum, file) => sum + file.size, 0);
